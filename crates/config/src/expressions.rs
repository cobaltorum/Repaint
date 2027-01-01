//! The small language that custom commands and AI Auto Moderation use for conditions and values,
//! such as `steps.history.count > 3 && !contains(args.reason, "appeal")`.
//!
//! [`Expression::compile`] checks the types of everything in an expression, so what's left to go
//! wrong when it runs is a division by zero or too much text.

use std::{collections::HashSet, ops::RangeInclusive, sync::LazyLock};

use regex_automata::meta::Regex;
use repaint_responses::{Object, VariableDefinition, VariableType};
use repaint_text::{format_number, is_whitespace, length, parse_number, trim};
use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

/// The longest an expression can be, in characters.
pub const MAX_LENGTH: usize = 1_024;

/// The most items a list can hold.
pub const MAX_LIST_LENGTH: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Base {
    #[serde(rename = "string")]
    Text,
    #[serde(rename = "number")]
    Number,
    #[serde(rename = "boolean")]
    Boolean,
    #[serde(rename = "null")]
    Empty,
    /// A list of items with fields, such as a member's infractions.
    #[serde(rename = "collection")]
    Items,
    /// A list of text, which the list functions work with.
    #[serde(rename = "list")]
    List,
}

/// What an expression or a variable holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Type {
    pub base: Base,
    pub nullable: bool,
}

impl Type {
    pub(crate) const TEXT: Self = Self::of(Base::Text);
    pub(crate) const NUMBER: Self = Self::of(Base::Number);
    pub(crate) const BOOLEAN: Self = Self::of(Base::Boolean);
    pub(crate) const LIST: Self = Self::of(Base::List);
    pub(crate) const EMPTY: Self = Self {
        base: Base::Empty,
        nullable: true,
    };

    pub(crate) const fn of(base: Base) -> Self {
        Self {
            base,
            nullable: false,
        }
    }

    pub fn of_variable(definition: &VariableDefinition) -> Self {
        let base = match definition.kind {
            VariableType::String => Base::Text,
            VariableType::Number => Base::Number,
            VariableType::Boolean => Base::Boolean,
            VariableType::Collection if is_text_list(definition) => Base::List,
            VariableType::Collection => Base::Items,
        };

        Self {
            base,
            nullable: definition.nullable && definition.kind != VariableType::Collection,
        }
    }

    /// Says what it is in words, such as "text or empty".
    pub fn describe(self) -> String {
        let name = match self.base {
            Base::Text => "text",
            Base::Number => "a number",
            Base::Boolean => "true or false",
            Base::Empty => "empty",
            Base::Items => "a list",
            Base::List => "a list of text",
        };

        if self.nullable && self.base != Base::Empty {
            format!("{name} or empty")
        } else {
            name.to_owned()
        }
    }
}

/// Whether each item of a list is only its text.
pub fn is_text_list(definition: &VariableDefinition) -> bool {
    definition.kind == VariableType::Collection
        && definition.items.len() == 1
        && definition.items.contains_key("value")
}

/// Why an expression can't be used, written for whoever is editing it.
#[derive(Clone, Debug, Error, PartialEq, Eq, Serialize)]
#[error("{message}")]
pub struct ExpressionError {
    pub message: String,
    /// Where the problem is, counted as JavaScript counts characters.
    pub offset: usize,
}

/// An expression that passed every check.
#[derive(Clone, Debug)]
pub struct Expression {
    root: Node,
    pub kind: Type,
    /// The variables it reads.
    pub variables: Vec<String>,
}

impl Expression {
    /// Checks an expression against the variables it can use.
    pub fn compile(
        source: &str,
        resolve: impl Fn(&str) -> Option<Type>,
    ) -> Result<Self, ExpressionError> {
        if trim(source).is_empty() {
            return Err(ExpressionError {
                message: "Enter an expression.".to_owned(),
                offset: 0,
            });
        }
        if length(source) > MAX_LENGTH {
            return Err(ExpressionError {
                message: format!("Expressions can be at most {MAX_LENGTH} characters."),
                offset: MAX_LENGTH,
            });
        }

        let mut parser = Parser::new(source, &resolve);
        let (root, kind) = parser.parse()?;

        Ok(Self {
            root,
            kind,
            variables: parser.variables,
        })
    }

    pub fn evaluate(
        &self,
        values: &Object,
        outside: &mut Outside<'_>,
    ) -> Result<Value, EvaluationError> {
        Ok(self.root.evaluate(values, outside)?.into())
    }
}

/// The most operations one expression can hold.
const MAX_PARTS: usize = 128;

const MAX_DEPTH: usize = 24;

#[derive(Clone, Debug)]
enum Node {
    Literal(Operand),
    Variable(String),
    Not(Box<Node>),
    Negate(Box<Node>),
    Binary(Operator, Box<Node>, Box<Node>),
    Call(&'static Function, Vec<Node>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Operator {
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
struct Parser<'r> {
    source: Vec<char>,
    resolve: &'r dyn Fn(&str) -> Option<Type>,
    variables: Vec<String>,
    position: usize,
    parts: usize,
}

impl<'r> Parser<'r> {
    fn new(source: &str, resolve: &'r dyn Fn(&str) -> Option<Type>) -> Self {
        Self {
            source: source.chars().collect(),
            resolve,
            variables: Vec::new(),
            position: 0,
            parts: 0,
        }
    }

    fn parse(&mut self) -> Parsed {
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

        let least = function.takes.start();
        let most = function.takes.end();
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

/// The most characters of text one value can hold. Without a limit, a command that keeps joining a
/// variable to itself would use up all the memory.
const MAX_TEXT: usize = 100_000;

/// What an expression can't work out by itself.
pub struct Outside<'a> {
    /// The current time, in seconds.
    pub now: i64,
    /// Gives a number from 0 up to but not including 1.
    pub random: &'a mut dyn FnMut() -> f64,
}

/// Why an expression stopped, written for whoever wrote it.
#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum EvaluationError {
    #[error("The expression divided by zero.")]
    DividedByZero,
    #[error("The expression made more than 100,000 characters of text.")]
    TooLong,
}

/// A value while an expression runs. Unlike JSON it can be an infinite number.
#[derive(Clone, Debug, PartialEq)]
enum Operand {
    Empty,
    Boolean(bool),
    Number(f64),
    Text(String),
    /// Text, or items with fields.
    List(Vec<Value>),
}

impl From<&Value> for Operand {
    fn from(value: &Value) -> Self {
        match value {
            Value::Null | Value::Object(_) => Self::Empty,
            Value::Bool(value) => Self::Boolean(*value),
            Value::Number(value) => Self::Number(value.as_f64().unwrap_or_default()),
            Value::String(value) => Self::Text(value.clone()),
            Value::Array(items) => Self::List(items.clone()),
        }
    }
}

impl From<Operand> for Value {
    fn from(operand: Operand) -> Self {
        match operand {
            Operand::Empty => Self::Null,
            Operand::Boolean(value) => value.into(),
            // Adding 0 turns -0 into 0, which is how JavaScript writes it.
            Operand::Number(value) => crate::rules::json_number(value + 0.0),
            Operand::Text(value) => value.into(),
            Operand::List(items) => items.into(),
        }
    }
}

/// Whether a value counts as true. Text does when it has more than whitespace.
pub fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Object(_) => true,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !trim(value).is_empty(),
        Value::Array(items) => !items.is_empty(),
    }
}

/// Writes a value as joining it to text does. Nothing is empty text.
pub fn to_text(value: &Value) -> String {
    Operand::from(value).text()
}

impl Operand {
    fn is_truthy(&self) -> bool {
        match self {
            Self::Empty => false,
            Self::Boolean(value) => *value,
            Self::Number(value) => *value != 0.0 && !value.is_nan(),
            Self::Text(value) => !trim(value).is_empty(),
            Self::List(items) => !items.is_empty(),
        }
    }

    /// The number it holds. Types were checked, so anything else is a variable that's missing.
    fn number(&self) -> f64 {
        match self {
            Self::Number(value) => *value,
            _ => 0.0,
        }
    }

    fn text(&self) -> String {
        match self {
            Self::Empty => String::new(),
            Self::Boolean(value) => value.to_string(),
            Self::Number(value) => format_number(*value),
            Self::Text(value) => value.clone(),
            Self::List(items) => items
                .iter()
                .map(|item| match item {
                    Value::Object(_) => "[object Object]".to_owned(),
                    _ => Self::from(item).text(),
                })
                .collect::<Vec<_>>()
                .join(","),
        }
    }

    /// The text of every item, which can also be saved as an item with a value.
    fn items(&self) -> Vec<String> {
        let Self::List(items) = self else {
            return Vec::new();
        };
        items
            .iter()
            .map(|item| Self::from(item.get("value").unwrap_or(item)).text())
            .collect()
    }

    fn within_limit(self) -> Result<Self, EvaluationError> {
        let size = match &self {
            Self::Text(text) => length(text),
            Self::List(items) => items.iter().filter_map(Value::as_str).map(length).sum(),
            _ => 0,
        };
        if size > MAX_TEXT {
            return Err(EvaluationError::TooLong);
        }

        Ok(self)
    }
}

/// Joins text, giving up once it's certainly over the limit.
fn join(items: impl IntoIterator<Item = impl AsRef<str>>, separator: &str) -> String {
    let mut text = String::new();
    for (index, item) in items.into_iter().enumerate() {
        if index > 0 {
            text.push_str(separator);
        }
        text.push_str(item.as_ref());
        // A character takes at most 3 bytes for each time JavaScript counts it.
        if text.len() > MAX_TEXT * 3 {
            break;
        }
    }

    text
}

impl Node {
    fn evaluate(
        &self,
        values: &Object,
        outside: &mut Outside<'_>,
    ) -> Result<Operand, EvaluationError> {
        Ok(match self {
            Self::Literal(value) => value.clone(),
            Self::Variable(name) => values.get(name).map_or(Operand::Empty, Operand::from),
            Self::Not(operand) => Operand::Boolean(!operand.evaluate(values, outside)?.is_truthy()),
            Self::Negate(operand) => Operand::Number(-operand.evaluate(values, outside)?.number()),
            Self::Binary(operator @ (Operator::And | Operator::Or), left, right) => {
                let decides = *operator == Operator::Or;
                if left.evaluate(values, outside)?.is_truthy() == decides {
                    return Ok(Operand::Boolean(decides));
                }
                Operand::Boolean(right.evaluate(values, outside)?.is_truthy())
            }
            Self::Binary(operator, left, right) => {
                let left = left.evaluate(values, outside)?;
                let right = right.evaluate(values, outside)?;
                binary(*operator, &left, &right)?.within_limit()?
            }
            Self::Call(function, arguments) => {
                let arguments = arguments
                    .iter()
                    .map(|argument| argument.evaluate(values, outside))
                    .collect::<Result<Vec<_>, _>>()?;
                (function.run)(&arguments, outside).within_limit()?
            }
        })
    }
}

fn binary(operator: Operator, left: &Operand, right: &Operand) -> Result<Operand, EvaluationError> {
    let compare = |test: fn(&f64, &f64) -> bool| {
        // Anything empty is neither less nor more.
        matches!((left, right), (Operand::Number(left), Operand::Number(right)) if test(left, right))
    };
    let first = left.number();
    let second = right.number();

    Ok(match operator {
        Operator::Equal => Operand::Boolean(left == right),
        Operator::NotEqual => Operand::Boolean(left != right),
        Operator::Less => Operand::Boolean(compare(f64::lt)),
        Operator::AtMost => Operand::Boolean(compare(f64::le)),
        Operator::More => Operand::Boolean(compare(f64::gt)),
        Operator::AtLeast => Operand::Boolean(compare(f64::ge)),
        Operator::Add => match (left, right) {
            (Operand::Number(_), Operand::Number(_)) => Operand::Number(first + second),
            _ => Operand::Text(left.text() + &right.text()),
        },
        Operator::Subtract => Operand::Number(first - second),
        Operator::Multiply => Operand::Number(first * second),
        Operator::Divide | Operator::Remainder if second == 0.0 => {
            return Err(EvaluationError::DividedByZero);
        }
        Operator::Divide => Operand::Number(first / second),
        Operator::Remainder => Operand::Number(first % second),
        Operator::And | Operator::Or => unreachable!("they decide before reading both sides"),
    })
}

/// The most times `repeat` repeats its text.
const MAX_REPEATS: f64 = 100.0;

/// The longest text `join` and `repeat` give.
const MAX_JOINED: usize = 2_000;

/// A function that expressions can call.
#[derive(Debug)]
struct Function {
    name: &'static str,
    /// How many values it takes.
    takes: RangeInclusive<usize>,
    /// Checks the types of its values and says what it gives.
    check: fn(&[Type]) -> Result<Type, String>,
    run: fn(&[Operand], &mut Outside<'_>) -> Operand,
}

fn function(name: &str) -> Option<&'static Function> {
    FUNCTIONS.iter().find(|function| function.name == name)
}

/// The functions' names, for the editor to suggest.
pub fn function_names() -> impl Iterator<Item = &'static str> {
    FUNCTIONS.iter().map(|function| function.name)
}

/// Requires one of some types.
fn one_of(kind: Type, bases: &[Base], message: &str) -> Result<(), String> {
    if bases.contains(&kind.base) {
        return Ok(());
    }
    Err(format!("{message}, not {}", kind.describe()))
}

/// Requires a number that's never empty.
fn number(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::Number], message)?;
    if kind.nullable {
        return Err(format!(
            "{message}, but this value may be empty. Use coalesce(value, 0) to give it a fallback"
        ));
    }
    Ok(())
}

fn text(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::Text, Base::Empty], message)
}

/// Requires text or a number, which lists keep as text.
fn item(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::Text, Base::Number, Base::Empty], message)
}

fn list(kind: Type, message: &str) -> Result<(), String> {
    one_of(kind, &[Base::List], message)
}

fn changes_text(kinds: &[Type]) -> Result<Type, String> {
    text(kinds[0], "this function needs text")?;
    Ok(Type {
        base: Base::Text,
        nullable: kinds[0].nullable,
    })
}

fn changes_number(kinds: &[Type]) -> Result<Type, String> {
    number(kinds[0], "this function needs a number")?;
    Ok(Type::NUMBER)
}

fn picks_number(kinds: &[Type]) -> Result<Type, String> {
    for kind in kinds {
        number(*kind, "min() and max() need numbers")?;
    }
    Ok(Type::NUMBER)
}

fn compares_text(kinds: &[Type]) -> Result<Type, String> {
    for kind in kinds {
        text(*kind, "text checks need text")?;
    }
    Ok(Type::BOOLEAN)
}

/// Takes text first, and numbers after it.
fn text_then_numbers(kinds: &[Type]) -> Result<Type, String> {
    text(kinds[0], "this function needs text there")?;
    for kind in &kinds[1..] {
        number(*kind, "this function needs a number there")?;
    }
    Ok(Type::TEXT)
}

fn only_text(kinds: &[Type]) -> Result<Type, String> {
    for kind in kinds {
        text(*kind, "this function needs text")?;
    }
    Ok(Type::TEXT)
}

/// The type that values share, leaving out those that are always empty.
fn shared_base(kinds: &[Type], message: &str) -> Result<Base, String> {
    let mut bases = kinds.iter().map(|kind| kind.base);
    let mut bases = bases.by_ref().filter(|base| *base != Base::Empty);
    let Some(first) = bases.next() else {
        return Ok(Base::Empty);
    };
    if bases.any(|base| base != first) {
        return Err(message.to_owned());
    }

    Ok(first)
}

fn change_text(value: &Operand, change: fn(&str) -> String) -> Operand {
    match value {
        Operand::Empty => Operand::Empty,
        _ => Operand::Text(change(&value.text())),
    }
}

/// A test of two texts, which nothing else passes.
fn test_text(values: &[Operand], test: fn(&str, &str) -> bool) -> Operand {
    Operand::Boolean(
        matches!(values, [Operand::Text(first), Operand::Text(second)] if test(first, second)),
    )
}

fn new_list(items: impl IntoIterator<Item = impl Into<Value>>) -> Operand {
    let items = items.into_iter().take(MAX_LIST_LENGTH);
    Operand::List(items.map(Into::into).collect())
}

fn text_or_empty(text: Option<impl Into<String>>) -> Operand {
    text.map_or(Operand::Empty, |text| Operand::Text(text.into()))
}

/// The item at a position counted from 1. Halves aren't positions.
fn at<T: Clone>(items: &[T], position: f64) -> Option<T> {
    let is_position = position >= 1.0 && position.fract() == 0.0;
    is_position
        .then(|| items.get(position as usize - 1).cloned())
        .flatten()
}

/// Cuts text to `MAX_JOINED` characters as JavaScript counts them, without splitting any.
fn cut(mut text: String) -> String {
    let mut length = 0;
    let end = text.char_indices().find(|(_, character)| {
        length += character.len_utf16();
        length > MAX_JOINED
    });
    if let Some((end, _)) = end {
        text.truncate(end);
    }

    text
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(is_whitespace).filter(|word| !word.is_empty())
}

/// The lowest or highest number, or not a number when one of them isn't.
fn pick_number(values: &[Operand], pick: fn(f64, f64) -> f64) -> Operand {
    let numbers = values.iter().map(Operand::number);
    let picked = numbers.reduce(|left, right| {
        if left.is_nan() || right.is_nan() {
            f64::NAN
        } else {
            pick(left, right)
        }
    });

    Operand::Number(picked.unwrap_or_default())
}

/// A random position in a list.
fn random_index(length: usize, outside: &mut Outside<'_>) -> usize {
    (((outside.random)() * length as f64) as usize).min(length.saturating_sub(1))
}

static FUNCTIONS: [Function; 37] = [
    Function {
        name: "lower",
        takes: 1..=1,
        check: changes_text,
        run: |values, _| change_text(&values[0], str::to_lowercase),
    },
    Function {
        name: "upper",
        takes: 1..=1,
        check: changes_text,
        run: |values, _| change_text(&values[0], str::to_uppercase),
    },
    Function {
        name: "trim",
        takes: 1..=1,
        check: changes_text,
        run: |values, _| change_text(&values[0], |text| trim(text).to_owned()),
    },
    Function {
        name: "length",
        takes: 1..=1,
        check: |kinds| {
            one_of(
                kinds[0],
                &[Base::Text, Base::Items, Base::List, Base::Empty],
                "length() needs text or a list",
            )?;
            Ok(Type::NUMBER)
        },
        run: |values, _| {
            Operand::Number(match &values[0] {
                Operand::List(items) => items.len(),
                other => repaint_text::length(&other.text()),
            } as f64)
        },
    },
    Function {
        name: "round",
        takes: 1..=1,
        check: changes_number,
        // JavaScript rounds halves up, also below zero.
        run: |values, _| {
            let number = values[0].number();
            Operand::Number(if number.fract() == -0.5 {
                number.ceil()
            } else {
                number.round()
            })
        },
    },
    Function {
        name: "floor",
        takes: 1..=1,
        check: changes_number,
        run: |values, _| Operand::Number(values[0].number().floor()),
    },
    Function {
        name: "ceil",
        takes: 1..=1,
        check: changes_number,
        run: |values, _| Operand::Number(values[0].number().ceil()),
    },
    Function {
        name: "abs",
        takes: 1..=1,
        check: changes_number,
        run: |values, _| Operand::Number(values[0].number().abs()),
    },
    Function {
        name: "min",
        takes: 2..=16,
        check: picks_number,
        run: |values, _| pick_number(values, f64::min),
    },
    Function {
        name: "max",
        takes: 2..=16,
        check: picks_number,
        run: |values, _| pick_number(values, f64::max),
    },
    Function {
        name: "coalesce",
        takes: 2..=16,
        check: |kinds| {
            Ok(Type {
                base: shared_base(kinds, "coalesce() values must share one type")?,
                nullable: kinds.last().is_some_and(|kind| kind.nullable),
            })
        },
        run: |values, _| {
            let first = values.iter().find(|value| **value != Operand::Empty);
            first.cloned().unwrap_or(Operand::Empty)
        },
    },
    Function {
        name: "if",
        takes: 3..=3,
        check: |kinds| {
            Ok(Type {
                base: shared_base(&kinds[1..], "if() values must share one type")?,
                nullable: kinds[1..]
                    .iter()
                    .any(|kind| kind.nullable || kind.base == Base::Empty),
            })
        },
        run: |values, _| values[if values[0].is_truthy() { 1 } else { 2 }].clone(),
    },
    Function {
        name: "contains",
        takes: 2..=2,
        check: |kinds| {
            if kinds[0].base != Base::List {
                return compares_text(kinds);
            }
            item(kinds[1], "contains() needs the text to find")?;
            Ok(Type::BOOLEAN)
        },
        run: |values, _| match &values[0] {
            list @ Operand::List(_) => Operand::Boolean(list.items().contains(&values[1].text())),
            _ => test_text(values, |text, part| text.contains(part)),
        },
    },
    Function {
        name: "list",
        takes: 0..=MAX_LIST_LENGTH,
        check: |kinds| {
            for kind in kinds {
                item(*kind, "list() needs text or numbers")?;
            }
            Ok(Type::LIST)
        },
        run: |values, _| new_list(values.iter().map(Operand::text)),
    },
    Function {
        name: "split",
        takes: 2..=2,
        check: |kinds| {
            item(kinds[0], "split() needs text to split")?;
            item(kinds[1], "split() needs the text to split at")?;
            Ok(Type::LIST)
        },
        run: |values, _| {
            let (text, separator) = (values[0].text(), values[1].text());
            if text.is_empty() || separator.is_empty() {
                new_list(text.chars().map(String::from))
            } else {
                new_list(text.split(&separator))
            }
        },
    },
    Function {
        name: "join",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "join() needs a list of text first")?;
            item(kinds[1], "join() needs the text to put between items")?;
            Ok(Type::TEXT)
        },
        run: |values, _| Operand::Text(cut(join(values[0].items(), &values[1].text()))),
    },
    Function {
        name: "item",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "item() needs a list of text first")?;
            number(kinds[1], "item() needs a position")?;
            Ok(Type {
                base: Base::Text,
                nullable: true,
            })
        },
        run: |values, _| text_or_empty(at(&values[0].items(), values[1].number().floor())),
    },
    Function {
        name: "pick",
        takes: 1..=1,
        check: |kinds| {
            list(kinds[0], "pick() needs a list of text")?;
            Ok(Type {
                base: Base::Text,
                nullable: true,
            })
        },
        run: |values, outside| {
            let mut items = values[0].items();
            if items.is_empty() {
                return Operand::Empty;
            }
            let index = random_index(items.len(), outside);
            Operand::Text(items.swap_remove(index))
        },
    },
    Function {
        name: "shuffle",
        takes: 1..=1,
        check: |kinds| {
            list(kinds[0], "shuffle() needs a list of text")?;
            Ok(Type::LIST)
        },
        run: |values, outside| {
            let mut items = values[0].items();
            for index in (1..items.len()).rev() {
                items.swap(index, random_index(index + 1, outside));
            }
            new_list(items)
        },
    },
    Function {
        name: "append",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "append() needs a list of text first")?;
            item(kinds[1], "append() needs the text to add")?;
            Ok(Type::LIST)
        },
        run: |values, _| new_list(values[0].items().into_iter().chain([values[1].text()])),
    },
    Function {
        name: "remove",
        takes: 2..=2,
        check: |kinds| {
            list(kinds[0], "remove() needs a list of text first")?;
            item(kinds[1], "remove() needs the text to remove")?;
            Ok(Type::LIST)
        },
        run: |values, _| {
            let removed = values[1].text();
            new_list(
                values[0]
                    .items()
                    .into_iter()
                    .filter(|item| *item != removed),
            )
        },
    },
    Function {
        name: "starts_with",
        takes: 2..=2,
        check: compares_text,
        run: |values, _| test_text(values, |text, part| text.starts_with(part)),
    },
    Function {
        name: "ends_with",
        takes: 2..=2,
        check: compares_text,
        run: |values, _| test_text(values, |text, part| text.ends_with(part)),
    },
    Function {
        name: "exists",
        takes: 1..=1,
        check: |_| Ok(Type::BOOLEAN),
        run: |values, _| Operand::Boolean(values[0] != Operand::Empty),
    },
    Function {
        name: "number",
        takes: 1..=1,
        check: |kinds| {
            item(kinds[0], "number() needs text or a number")?;
            Ok(Type {
                base: Base::Number,
                nullable: true,
            })
        },
        run: |values, _| match &values[0] {
            Operand::Number(number) => Operand::Number(*number),
            other => parse_number(&other.text()).map_or(Operand::Empty, Operand::Number),
        },
    },
    Function {
        name: "text",
        takes: 1..=1,
        check: |_| Ok(Type::TEXT),
        run: |values, _| Operand::Text(values[0].text()),
    },
    Function {
        name: "now",
        takes: 0..=0,
        check: |_| Ok(Type::NUMBER),
        run: |_, outside| Operand::Number(outside.now as f64),
    },
    Function {
        name: "random",
        takes: 2..=2,
        check: |kinds| {
            for kind in kinds {
                number(*kind, "random() needs the lowest and highest numbers")?;
            }
            Ok(Type::NUMBER)
        },
        run: |values, outside| {
            let first = values[0].number();
            let second = values[1].number();
            let low = first.min(second).ceil();
            let high = first.max(second).floor();
            Operand::Number(low + ((outside.random)() * (high - low + 1.0)).floor())
        },
    },
    Function {
        name: "char_at",
        takes: 2..=2,
        check: text_then_numbers,
        run: |values, _| {
            let characters: Vec<char> = values[0].text().chars().collect();
            let found = at(&characters, values[1].number());
            Operand::Text(found.map(String::from).unwrap_or_default())
        },
    },
    Function {
        name: "substring",
        takes: 2..=3,
        check: text_then_numbers,
        run: |values, _| {
            let start = values[1].number().floor().max(1.0) as usize - 1;
            let length = values
                .get(2)
                .map_or(usize::MAX, |length| length.number().floor() as usize);
            let text = values[0].text();
            Operand::Text(text.chars().skip(start).take(length).collect())
        },
    },
    Function {
        name: "index_of",
        takes: 2..=2,
        check: |kinds| {
            for kind in kinds {
                text(*kind, "index_of() needs text")?;
            }
            Ok(Type::NUMBER)
        },
        run: |values, _| {
            let text = values[0].text();
            let found = text.find(&values[1].text());
            Operand::Number(found.map_or(0, |index| text[..index].chars().count() + 1) as f64)
        },
    },
    Function {
        name: "replace",
        takes: 3..=3,
        check: only_text,
        run: |values, _| {
            let [text, from, to] = [0, 1, 2].map(|index| values[index].text());
            Operand::Text(if from.is_empty() {
                join(text.chars().map(String::from), &to)
            } else {
                join(text.split(&from), &to)
            })
        },
    },
    Function {
        name: "repeat",
        takes: 2..=2,
        check: text_then_numbers,
        run: |values, _| {
            let count = values[1].number().floor().min(MAX_REPEATS) as usize;
            Operand::Text(cut(join(std::iter::repeat_n(values[0].text(), count), "")))
        },
    },
    Function {
        name: "word",
        takes: 2..=2,
        check: text_then_numbers,
        run: |values, _| {
            let text = values[0].text();
            let words: Vec<&str> = words(&text).collect();
            Operand::Text(
                at(&words, values[1].number())
                    .unwrap_or_default()
                    .to_owned(),
            )
        },
    },
    Function {
        name: "word_count",
        takes: 1..=1,
        check: |kinds| {
            text(kinds[0], "word_count() needs text")?;
            Ok(Type::NUMBER)
        },
        run: |values, _| Operand::Number(words(&values[0].text()).count() as f64),
    },
    Function {
        name: "set_char",
        takes: 3..=3,
        check: |kinds| {
            text(kinds[0], "set_char() needs text first")?;
            number(kinds[1], "set_char() needs a position second")?;
            text(kinds[2], "set_char() needs text last")?;
            Ok(Type::TEXT)
        },
        run: |values, _| {
            let mut characters: Vec<String> = values[0].text().chars().map(String::from).collect();
            let position = values[1].number().floor();
            if position >= 1.0
                && let Some(character) = characters.get_mut(position as usize - 1)
            {
                *character = values[2].text();
            }
            Operand::Text(join(characters, ""))
        },
    },
    Function {
        name: "reveal",
        takes: 2..=3,
        check: only_text,
        run: |values, _| {
            static LETTER: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("the pattern is written here"));
            let shown: HashSet<char> = values[1].text().to_lowercase().chars().collect();
            let hidden = match values.get(2) {
                None | Some(Operand::Empty) => "_".to_owned(),
                Some(hidden) => hidden.text(),
            };
            let text = values[0].text();
            let characters = text.chars().map(|character| {
                let mut lower = character.to_lowercase();
                let is_shown = lower.next().is_some_and(|first| shown.contains(&first))
                    && lower.next().is_none();
                let character = character.to_string();

                if !is_shown && LETTER.is_match(&character) {
                    hidden.clone()
                } else {
                    character
                }
            });

            Operand::Text(join(characters, ""))
        },
    },
];
