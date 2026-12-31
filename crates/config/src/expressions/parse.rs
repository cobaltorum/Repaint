use super::evaluate::Operand;
use super::functions::{Function, function, number, one_of};
use super::{Base, ExpressionError, Type};

/// The most operations one expression can hold.
const MAX_PARTS: usize = 128;

const MAX_DEPTH: usize = 24;

#[derive(Clone, Debug)]
pub(super) enum Node {
    Literal(Operand),
    Variable(String),
    Not(Box<Node>),
    Negate(Box<Node>),
    Binary(Operator, Box<Node>, Box<Node>),
    Call(&'static Function, Vec<Node>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Operator {
    Or,
    And,
    Equal,
    NotEqual,
    AtMost,
    AtLeast,
    Less,
    More,
    Add,
    Subtract,
    Multiply,
    Divide,
    Remainder,
}

/// The operators by how tightly they bind, loosest first.
const LEVELS: [&[(&str, Operator)]; 6] = [
    &[("||", Operator::Or)],
    &[("&&", Operator::And)],
    &[("==", Operator::Equal), ("!=", Operator::NotEqual)],
    &[
        ("<=", Operator::AtMost),
        (">=", Operator::AtLeast),
        ("<", Operator::Less),
        (">", Operator::More),
    ],
    &[("+", Operator::Add), ("-", Operator::Subtract)],
    &[
        ("*", Operator::Multiply),
        ("/", Operator::Divide),
        ("%", Operator::Remainder),
    ],
];

type Parsed = Result<(Node, Type), ExpressionError>;

/// Reads an expression from left to right, checking types along the way.
pub(super) struct Parser<'r> {
    source: Vec<char>,
    resolve: &'r dyn Fn(&str) -> Option<Type>,
    pub(super) variables: Vec<String>,
    position: usize,
    parts: usize,
}

impl<'r> Parser<'r> {
    pub(super) fn new(source: &str, resolve: &'r dyn Fn(&str) -> Option<Type>) -> Self {
        Self {
            source: source.chars().collect(),
            resolve,
            variables: Vec::new(),
            position: 0,
            parts: 0,
        }
    }

    pub(super) fn parse(&mut self) -> Parsed {
        let root = self.binary(0, 0)?;
        self.skip_whitespace();
        match self.peek() {
            Some(character) => Err(self.error(format!("Unexpected \"{character}\"."))),
            None => Ok(root),
        }
    }

    /// Reads operators of one level, which apply from left to right.
    fn binary(&mut self, level: usize, depth: usize) -> Parsed {
        let Some(operators) = LEVELS.get(level) else {
            return self.unary(depth);
        };

        let mut left = self.binary(level + 1, depth)?;
        loop {
            let start = self.position;
            let Some((symbol, operator)) = self.operator(operators) else {
                return Ok(left);
            };
            let right = self.binary(level + 1, depth)?;
            let kind = check_binary(symbol, operator, left.1, right.1);
            left = self.part(
                Node::Binary(operator, Box::new(left.0), Box::new(right.0)),
                kind,
                start,
            )?;
        }
    }

    fn unary(&mut self, depth: usize) -> Parsed {
        if depth > MAX_DEPTH {
            return Err(self.error("This expression is nested too deeply."));
        }
        self.skip_whitespace();
        let start = self.position;
        let next = self.source.get(start + 1);

        match self.peek() {
            Some('!') if next != Some(&'=') => {
                self.position += 1;
                let (operand, _) = self.unary(depth + 1)?;
                self.part(Node::Not(Box::new(operand)), Ok(Type::BOOLEAN), start)
            }
            Some('-') if !next.is_some_and(char::is_ascii_digit) => {
                self.position += 1;
                let (operand, kind) = self.unary(depth + 1)?;
                let kind = number(kind, "Negation needs a number").map(|()| Type::NUMBER);
                self.part(Node::Negate(Box::new(operand)), kind, start)
            }
            _ => self.primary(depth),
        }
    }

    /// Reads a value, a variable, a function call or something in parentheses.
    fn primary(&mut self, depth: usize) -> Parsed {
        let start = self.position;
        match self.peek() {
            Some('(') => {
                self.position += 1;
                let inner = self.binary(0, depth + 1)?;
                self.expect(')', "Expected a closing parenthesis.")?;
                return Ok(inner);
            }
            Some(quote @ ('"' | '\'')) => {
                let text = self.text(quote)?;
                return self.literal(Operand::Text(text), Type::TEXT, start);
            }
            _ => {}
        }

        if let Some(number) = self.number() {
            return self.literal(Operand::Number(number), Type::NUMBER, start);
        }
        let Some(name) = self.name() else {
            return Err(self.error("Expected a value, a variable, or a function call."));
        };
        match name.as_str() {
            "true" | "false" => {
                return self.literal(Operand::Boolean(name == "true"), Type::BOOLEAN, start);
            }
            "null" => return self.literal(Operand::Empty, Type::EMPTY, start),
            _ => {}
        }

        self.skip_whitespace();
        if self.peek() == Some('(') {
            return self.call(&name, start, depth);
        }
        let Some(kind) = (self.resolve)(&name) else {
            return Err(self.error_at(format!("\"{name}\" isn't available here."), start));
        };
        if !self.variables.contains(&name) {
            self.variables.push(name.clone());
        }
        self.part(Node::Variable(name), Ok(kind), start)
    }

    fn call(&mut self, name: &str, start: usize, depth: usize) -> Parsed {
        let Some(function) = function(name) else {
            return Err(self.error_at(format!("There is no function \"{name}\"."), start));
        };

        let mut arguments = Vec::new();
        let mut kinds = Vec::new();
        self.position += 1;
        self.skip_whitespace();
        if self.peek() != Some(')') {
            loop {
                let (argument, kind) = self.binary(0, depth + 1)?;
                arguments.push(argument);
                kinds.push(kind);
                self.skip_whitespace();
                if self.peek() != Some(',') {
                    break;
                }
                self.position += 1;
            }
        }
        self.expect(')', &format!("Expected \")\" to close {name}()."))?;

        let (least, most) = (function.takes.start(), function.takes.end());
        if !function.takes.contains(&arguments.len()) {
            let count = if least == most {
                least.to_string()
            } else {
                format!("{least} to {most}")
            };
            let plural = if *most == 1 { "" } else { "s" };
            return Err(self.error_at(format!("{name}() takes {count} value{plural}."), start));
        }
        self.part(
            Node::Call(function, arguments),
            (function.check)(&kinds),
            start,
        )
    }

    fn literal(&mut self, value: Operand, kind: Type, start: usize) -> Parsed {
        self.part(Node::Literal(value), Ok(kind), start)
    }

    /// Counts a part and says what's wrong with its types.
    fn part(&mut self, node: Node, kind: Result<Type, String>, start: usize) -> Parsed {
        self.parts += 1;
        if self.parts > MAX_PARTS {
            let message = format!("Expressions can have at most {MAX_PARTS} parts.");
            return Err(self.error_at(message, start));
        }
        match kind {
            Ok(kind) => Ok((node, kind)),
            Err(mut message) => {
                message[..1].make_ascii_uppercase();
                message.push('.');
                Err(self.error_at(message, start))
            }
        }
    }

    fn operator(
        &mut self,
        operators: &[(&'static str, Operator)],
    ) -> Option<(&'static str, Operator)> {
        self.skip_whitespace();
        let rest = &self.source[self.position..];
        let (symbol, operator) = *operators
            .iter()
            .find(|(symbol, _)| symbol.chars().eq(rest.iter().copied().take(symbol.len())))?;
        self.position += symbol.len();
        Some((symbol, operator))
    }

    fn number(&mut self) -> Option<f64> {
        let rest = &self.source[self.position..];
        let digits = |from: usize| {
            let digits = rest.iter().skip(from).take_while(|c| c.is_ascii_digit());
            digits.count()
        };

        let mut end = usize::from(rest.first() == Some(&'-'));
        end += match rest.get(end)? {
            '0' => 1,
            _ => Some(digits(end)).filter(|count| *count > 0)?,
        };
        if rest.get(end) == Some(&'.') && digits(end + 1) > 0 {
            end += 1 + digits(end + 1);
        }

        let text: String = rest[..end].iter().collect();
        self.position += end;
        text.parse().ok()
    }

    /// Reads a name, which can have parts joined by dots.
    fn name(&mut self) -> Option<String> {
        let starts = |character: &char| character.is_ascii_alphabetic() || *character == '_';
        let rest = &self.source[self.position..];
        rest.first().filter(|first| starts(first))?;

        let mut end = 0;
        while let Some(character) = rest.get(end) {
            let continues = starts(character)
                || character.is_ascii_digit()
                || (*character == '.' && rest.get(end + 1).is_some_and(starts));
            if !continues {
                break;
            }
            end += 1;
        }
        self.position += end;
        Some(rest[..end].iter().collect())
    }

    /// Reads quoted text.
    fn text(&mut self, quote: char) -> Result<String, ExpressionError> {
        let start = self.position;
        self.position += 1;

        let mut text = String::new();
        while let Some(character) = self.peek() {
            self.position += 1;
            if character == quote {
                return Ok(text);
            }
            if character != '\\' {
                text.push(character);
                continue;
            }
            text.push(match self.peek() {
                Some('n') => '\n',
                Some('t') => '\t',
                Some(escaped @ ('\\' | '"' | '\'')) => escaped,
                _ => return Err(self.error_at("Unknown escape in text.", self.position - 1)),
            });
            self.position += 1;
        }
        Err(self.error_at("This text is missing its closing quote.", start))
    }

    fn expect(&mut self, character: char, message: &str) -> Result<(), ExpressionError> {
        self.skip_whitespace();
        if self.peek() != Some(character) {
            return Err(self.error(message));
        }
        self.position += 1;
        Ok(())
    }

    fn peek(&self) -> Option<char> {
        self.source.get(self.position).copied()
    }

    fn skip_whitespace(&mut self) {
        while self.peek().is_some_and(repaint_text::is_whitespace) {
            self.position += 1;
        }
    }

    fn error(&self, message: impl Into<String>) -> ExpressionError {
        self.error_at(message, self.position)
    }

    fn error_at(&self, message: impl Into<String>, position: usize) -> ExpressionError {
        let before = self.source.iter().take(position);
        ExpressionError {
            message: message.into(),
            offset: before.map(|character| character.len_utf16()).sum(),
        }
    }
}

fn check_binary(symbol: &str, operator: Operator, left: Type, right: Type) -> Result<Type, String> {
    let both = |bases: &[Base], message: &str| {
        one_of(left, bases, message)?;
        one_of(right, bases, message)
    };
    let numbers = |message: &str| {
        number(left, message)?;
        number(right, message)
    };

    match operator {
        Operator::Or | Operator::And => Ok(Type::BOOLEAN),
        Operator::Equal | Operator::NotEqual => {
            if left.base == Base::List || right.base == Base::List {
                return Err("Lists can't be compared. Use contains() or length()".to_owned());
            }
            Ok(Type::BOOLEAN)
        }
        Operator::Less | Operator::AtMost | Operator::More | Operator::AtLeast => {
            both(&[Base::Number, Base::Empty], "Comparisons need numbers")?;
            Ok(Type::BOOLEAN)
        }
        Operator::Add if left.base == Base::Number && right.base == Base::Number => {
            numbers("Addition needs numbers")?;
            Ok(Type::NUMBER)
        }
        Operator::Add => {
            both(
                &[Base::Text, Base::Number, Base::Boolean, Base::Empty],
                "Joining needs values",
            )?;
            Ok(Type::TEXT)
        }
        _ => {
            numbers(&format!("\"{symbol}\" needs numbers"))?;
            Ok(Type::NUMBER)
        }
    }
}
