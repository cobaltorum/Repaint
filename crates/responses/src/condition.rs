use repaint_text::{is_whitespace, length, trim};
use serde_json::Value;

use crate::compile::{Compiler, TemplateError};
use crate::render::Values;
use crate::shorten::is_longer;
use crate::variables::VariableType;

const MAX_LENGTH: usize = 2048;
const MAX_OPERATIONS: usize = 128;
const MAX_DEPTH: usize = 16;

/// Where a variable's value is while rendering.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Slot {
    /// A variable given to the render.
    Root(usize),
    /// A property of an item being repeated.
    Item(usize),
}

#[derive(Debug)]
pub(crate) enum Condition {
    Value(Operand),
    Not(Box<Condition>),
    All(Vec<Condition>),
    Any(Vec<Condition>),
    Compare {
        left: Operand,
        operator: Operator,
        right: Operand,
    },
}

#[derive(Debug)]
pub(crate) enum Operand {
    Literal(Value),
    Variable(Slot),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Operator {
    Equal,
    NotEqual,
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
    Contains,
    StartsWith,
    EndsWith,
}

/// Operators by the name structured conditions give them.
const OPERATORS: [(&str, Operator); 9] = [
    ("eq", Operator::Equal),
    ("ne", Operator::NotEqual),
    ("lt", Operator::Less),
    ("lte", Operator::LessOrEqual),
    ("gt", Operator::Greater),
    ("gte", Operator::GreaterOrEqual),
    ("contains", Operator::Contains),
    ("starts_with", Operator::StartsWith),
    ("ends_with", Operator::EndsWith),
];

/// Operators as expressions write them, longest first.
const SYMBOLS: [(&str, Operator); 6] = [
    ("==", Operator::Equal),
    ("!=", Operator::NotEqual),
    ("<=", Operator::LessOrEqual),
    (">=", Operator::GreaterOrEqual),
    ("<", Operator::Less),
    (">", Operator::Greater),
];

impl Condition {
    /// Whether the condition passes. Missing values never pass an ordering or text check.
    pub(crate) fn passes(&self, values: &Values) -> bool {
        match self {
            Self::Value(operand) => match operand.value(values) {
                Value::String(text) => !trim(text).is_empty(),
                value => is_truthy(value),
            },
            Self::Not(condition) => !condition.passes(values),
            Self::All(conditions) => conditions.iter().all(|condition| condition.passes(values)),
            Self::Any(conditions) => conditions.iter().any(|condition| condition.passes(values)),
            Self::Compare {
                left,
                operator,
                right,
            } => operator.compare(left.value(values), right.value(values)),
        }
    }
}

impl Operand {
    fn value<'a>(&'a self, values: &Values<'a>) -> &'a Value {
        match self {
            Self::Literal(value) => value,
            Self::Variable(slot) => values.get(*slot),
        }
    }
}

impl Operator {
    fn compare(self, left: &Value, right: &Value) -> bool {
        match self {
            Self::Equal => is_same(left, right),
            Self::NotEqual => !is_same(left, right),
            Self::Less | Self::LessOrEqual | Self::Greater | Self::GreaterOrEqual => {
                let (Some(left), Some(right)) = (left.as_f64(), right.as_f64()) else {
                    return false;
                };
                match self {
                    Self::Less => left < right,
                    Self::LessOrEqual => left <= right,
                    Self::Greater => left > right,
                    _ => left >= right,
                }
            }
            Self::Contains | Self::StartsWith | Self::EndsWith => {
                let (Some(left), Some(right)) = (left.as_str(), right.as_str()) else {
                    return false;
                };
                match self {
                    Self::Contains => left.contains(right),
                    Self::StartsWith => left.starts_with(right),
                    _ => left.ends_with(right),
                }
            }
        }
    }
}

/// Whether JavaScript would treat the value as true in an `if`.
pub(crate) fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Compares two values as JavaScript's `===` does, where 1 and 1.0 are the same number.
fn is_same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        _ => left == right,
    }
}

/// Finds the `}}` that ends an inline condition, skipping any inside quotes. The text starts right
/// after `{{#if`.
pub(crate) fn inline_end(text: &str) -> Option<usize> {
    let mut quote = None;
    let mut counted = 0;
    let mut characters = text.char_indices();

    while let Some((index, character)) = characters.next() {
        if counted > MAX_LENGTH {
            return None;
        }
        counted += character.len_utf16();

        match quote {
            Some(_) if character == '\\' => {
                counted += characters
                    .next()
                    .map_or(0, |(_, escaped)| escaped.len_utf16());
            }
            Some(open) if character == open => quote = None,
            Some(_) => {}
            None if matches!(character, '"' | '\'') => quote = Some(character),
            None if text[index..].starts_with("}}") => return Some(index),
            None => {}
        }
    }

    None
}

/// An operand and the type it was declared with, or none for `null`.
type TypedOperand = (Operand, Option<VariableType>);

/// Checks one condition. Expressions are only compared, never run.
pub(crate) struct Parser<'p, 'v, 't> {
    compiler: &'p mut Compiler<'v>,
    operations: usize,
    /// What's left of the expression being read.
    rest: &'t str,
}

type Parsed<T> = Result<T, TemplateError>;

impl<'p, 'v, 't> Parser<'p, 'v, 't> {
    pub(crate) fn parse(
        compiler: &'p mut Compiler<'v>,
        condition: Option<&'t Value>,
    ) -> Parsed<Condition> {
        Self {
            compiler,
            operations: 0,
            rest: "",
        }
        .condition(condition, 0)
    }

    /// Parses the condition of an `{{#if}}`.
    pub(crate) fn parse_inline(compiler: &'p mut Compiler<'v>, text: &'t str) -> Parsed<Condition> {
        Self {
            compiler,
            operations: 0,
            rest: "",
        }
        .expression(text, 0)
    }

    fn condition(&mut self, value: Option<&'t Value>, depth: usize) -> Parsed<Condition> {
        self.check_depth(depth)?;

        let condition = match value {
            Some(Value::String(text)) => return self.expression(text, depth),
            Some(Value::Object(condition)) => condition,
            _ => return self.fail("Expected a condition expression or object."),
        };

        for kind in ["all", "any"] {
            let Some(entries) = condition.get(kind) else {
                continue;
            };
            let entries = match entries {
                Value::Array(entries)
                    if condition.len() == 1 && (1..=MAX_OPERATIONS).contains(&entries.len()) =>
                {
                    entries
                }
                _ => {
                    return self.fail(format!(
                        "{kind} requires a non-empty array of at most {MAX_OPERATIONS} conditions."
                    ));
                }
            };

            let conditions = entries
                .iter()
                .map(|entry| self.condition(Some(entry), depth + 1))
                .collect::<Parsed<Vec<_>>>()?;
            return self.count(match kind {
                "all" => Condition::All(conditions),
                _ => Condition::Any(conditions),
            });
        }

        if let Some(inner) = condition.get("not") {
            if condition.len() != 1 {
                return self.fail("not accepts only one condition.");
            }
            let inner = self.condition(Some(inner), depth + 1)?;
            return self.count(Condition::Not(Box::new(inner)));
        }

        let (3, Some(left), Some(operator), Some(right)) = (
            condition.len(),
            condition.get("left"),
            condition.get("operator"),
            condition.get("right"),
        ) else {
            return self.fail("A comparison requires left, operator, and right.");
        };
        let Some(&(_, operator)) = OPERATORS.iter().find(|(name, _)| operator == name) else {
            return self.fail("Unknown condition operator.");
        };

        let left = self.structured_operand(left)?;
        let right = self.structured_operand(right)?;
        self.comparison(left, operator, right)
    }

    fn expression(&mut self, text: &'t str, depth: usize) -> Parsed<Condition> {
        if trim(text).is_empty() || is_longer(text, MAX_LENGTH) {
            return self.fail(format!(
                "Conditions must contain 1–{MAX_LENGTH} characters."
            ));
        }

        self.rest = text;
        let condition = self.either(depth)?;
        self.skip_whitespace();
        if !self.rest.is_empty() {
            return self.fail("Unexpected text in condition.");
        }
        Ok(condition)
    }

    /// Reads conditions joined by `||`, which binds looser than `&&`.
    fn either(&mut self, depth: usize) -> Parsed<Condition> {
        let first = self.both(depth)?;
        if !self.take("||") {
            return Ok(first);
        }

        let mut conditions = vec![first, self.both(depth)?];
        while self.take("||") {
            conditions.push(self.both(depth)?);
        }
        self.count(Condition::Any(conditions))
    }

    fn both(&mut self, depth: usize) -> Parsed<Condition> {
        let first = self.single(depth)?;
        if !self.take("&&") {
            return Ok(first);
        }

        let mut conditions = vec![first, self.single(depth)?];
        while self.take("&&") {
            conditions.push(self.single(depth)?);
        }
        self.count(Condition::All(conditions))
    }

    fn single(&mut self, depth: usize) -> Parsed<Condition> {
        self.check_depth(depth)?;

        if self.take("!") {
            let inner = self.single(depth + 1)?;
            return self.count(Condition::Not(Box::new(inner)));
        }
        if self.take("(") {
            let inner = self.either(depth + 1)?;
            if !self.take(")") {
                return self.fail("Expected a closing parenthesis.");
            }
            return Ok(inner);
        }

        self.skip_whitespace();
        if let Some(operator) = self.take_call() {
            let left = self.operand()?;
            if !self.take(",") {
                return self.fail("Text checks require two operands separated by a comma.");
            }
            let right = self.operand()?;
            if !self.take(")") {
                return self.fail("Expected a closing parenthesis after the text check.");
            }
            return self.comparison(left, operator, right);
        }

        let left = self.operand()?;
        for (symbol, operator) in SYMBOLS {
            if self.take(symbol) {
                let right = self.operand()?;
                return self.comparison(left, operator, right);
            }
        }
        self.count(Condition::Value(left.0))
    }

    /// Takes the name and opening parenthesis of a text check, such as `contains(`.
    fn take_call(&mut self) -> Option<Operator> {
        let (operator, after) = OPERATORS[6..].iter().find_map(|(name, operator)| {
            let after = self.rest.strip_prefix(name)?;
            Some((
                *operator,
                after
                    .trim_start_matches(is_whitespace)
                    .strip_prefix('(')?
                    .len(),
            ))
        })?;

        self.advance(self.rest.len() - after);
        Some(operator)
    }

    fn operand(&mut self) -> Parsed<TypedOperand> {
        self.skip_whitespace();

        if let Some(quote) = self
            .rest
            .chars()
            .next()
            .filter(|first| matches!(first, '"' | '\''))
        {
            let text = self.quoted(quote)?;
            return self.literal(Value::String(text));
        }

        let digits = number_length(self.rest);
        if digits > 0 {
            let number: f64 = self.rest[..digits].parse().unwrap_or(f64::INFINITY);
            self.advance(digits);
            return match serde_json::Number::from_f64(number) {
                Some(number) => self.literal(Value::Number(number)),
                None => self.fail("Condition numbers must be finite."),
            };
        }

        let name = &self.rest[..name_length(self.rest)];
        self.advance(name.len());
        match name {
            "" => self.fail("Expected a variable, quoted string, number, boolean, or null."),
            "true" => self.literal(Value::Bool(true)),
            "false" => self.literal(Value::Bool(false)),
            "null" => self.literal(Value::Null),
            name => self.variable(name),
        }
    }

    fn quoted(&mut self, quote: char) -> Parsed<String> {
        // Collected in UTF-16, since \u escapes can spell an emoji in two halves.
        let mut units = Vec::new();
        self.advance(1);

        while let Some(character) = self.next_character() {
            if character == quote {
                return Ok(String::from_utf16_lossy(&units));
            }
            if character < ' ' {
                return self.fail("Control characters must be escaped in condition strings.");
            }
            if character != '\\' {
                units.extend(character.encode_utf16(&mut [0; 2]).iter());
                continue;
            }

            units.push(match self.next_character() {
                Some('n') => 0x0a,
                Some('r') => 0x0d,
                Some('t') => 0x09,
                Some('b') => 0x08,
                Some('f') => 0x0c,
                Some(same @ ('"' | '\'' | '\\' | '/')) => same as u16,
                Some('u') => {
                    let digits = self
                        .rest
                        .get(..4)
                        .filter(|digits| digits.bytes().all(|digit| digit.is_ascii_hexdigit()));
                    let Some(unit) = digits.and_then(|digits| u16::from_str_radix(digits, 16).ok())
                    else {
                        return self.fail("Invalid Unicode escape in condition string.");
                    };
                    self.advance(4);
                    unit
                }
                _ => return self.fail("Invalid escape in condition string."),
            });
        }

        self.fail("Unclosed quoted string in condition.")
    }

    /// Reads an operand of a structured condition, where text is always literal and a variable is
    /// written `{"$var": "name"}`.
    fn structured_operand(&mut self, value: &Value) -> Parsed<TypedOperand> {
        if let Value::Object(reference) = value {
            return match reference.get("$var") {
                Some(Value::String(name)) if reference.len() == 1 => self.variable(name),
                _ => self.fail("A variable reference must contain only $var."),
            };
        }
        self.literal(value.clone())
    }

    fn variable(&mut self, name: &str) -> Parsed<TypedOperand> {
        if name.is_empty() || is_longer(name, MAX_LENGTH) {
            return self.fail("Invalid condition variable name.");
        }
        let Some((slot, definition)) = self.compiler.resolve(name) else {
            return self.fail(format!("Unknown response variable \"{name}\"."));
        };
        if definition.kind == VariableType::Collection {
            return self.fail("Conditions cannot use collection variables directly.");
        }
        Ok((Operand::Variable(slot), Some(definition.kind)))
    }

    fn literal(&self, value: Value) -> Parsed<TypedOperand> {
        let kind = match &value {
            Value::Null => None,
            Value::Bool(_) => Some(VariableType::Boolean),
            Value::Number(_) => Some(VariableType::Number),
            Value::String(text) if length(text) > MAX_LENGTH => {
                return self.fail("Condition string literal is too long.");
            }
            Value::String(_) => Some(VariableType::String),
            Value::Array(_) | Value::Object(_) => {
                return self
                    .fail("Condition operands must be primitive values or $var references.");
            }
        };
        Ok((Operand::Literal(value), kind))
    }

    /// Refuses comparing values of different types, instead of converting them while rendering.
    fn comparison(
        &mut self,
        (left, left_type): TypedOperand,
        operator: Operator,
        (right, right_type): TypedOperand,
    ) -> Parsed<Condition> {
        if matches!(operator, Operator::Equal | Operator::NotEqual) {
            if left_type != right_type && left_type.is_some() && right_type.is_some() {
                return self.fail("Equality comparisons require matching operand types.");
            }
        } else {
            let is_text = matches!(
                operator,
                Operator::Contains | Operator::StartsWith | Operator::EndsWith
            );
            let expected = if is_text {
                VariableType::String
            } else {
                VariableType::Number
            };
            if left_type != Some(expected) || right_type != Some(expected) {
                let name = OPERATORS
                    .iter()
                    .find(|(_, other)| *other == operator)
                    .map_or("", |(name, _)| name);
                return self.fail(format!("{name} requires two {} operands.", expected.name()));
            }
        }

        self.count(Condition::Compare {
            left,
            operator,
            right,
        })
    }

    fn count(&mut self, condition: Condition) -> Parsed<Condition> {
        self.operations += 1;
        if self.operations > MAX_OPERATIONS {
            return self.fail(format!(
                "Conditions cannot exceed {MAX_OPERATIONS} operations."
            ));
        }
        Ok(condition)
    }

    fn check_depth(&self, depth: usize) -> Parsed<()> {
        if depth > MAX_DEPTH {
            return self.fail(format!(
                "Conditions cannot exceed {MAX_DEPTH} nested levels."
            ));
        }
        Ok(())
    }

    fn skip_whitespace(&mut self) {
        let skipped = self.rest.len() - self.rest.trim_start_matches(is_whitespace).len();
        self.advance(skipped);
    }

    /// Takes an exact piece of the grammar, after any whitespace.
    fn take(&mut self, token: &str) -> bool {
        self.skip_whitespace();
        let found = self.rest.starts_with(token);
        if found {
            self.advance(token.len());
        }
        found
    }

    fn next_character(&mut self) -> Option<char> {
        let character = self.rest.chars().next()?;
        self.advance(character.len_utf8());
        Some(character)
    }

    fn advance(&mut self, bytes: usize) {
        self.rest = &self.rest[bytes..];
    }

    fn fail<T>(&self, message: impl Into<String>) -> Parsed<T> {
        self.compiler.fail(message)
    }
}

/// How much of the start of the text is a JSON number.
fn number_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    let digits = |start: usize| {
        bytes[start.min(bytes.len())..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count()
    };

    let start = usize::from(bytes.first() == Some(&b'-'));
    let mut end = start
        + if bytes.get(start) == Some(&b'0') {
            1
        } else {
            digits(start)
        };
    if end == start {
        return 0;
    }

    if bytes.get(end) == Some(&b'.') && digits(end + 1) > 0 {
        end += 1 + digits(end + 1);
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
        let exponent = digits(end + 1 + sign);
        if exponent > 0 {
            end += 1 + sign + exponent;
        }
    }
    end
}

/// How much of the start of the text is a variable name, such as `entry.reason`.
fn name_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut end = 0;

    loop {
        let start = if end == 0 { 0 } else { end + 1 };
        let is_name_start = bytes
            .get(start)
            .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_');
        if !is_name_start || (end > 0 && bytes[end] != b'.') {
            return end;
        }
        let part = bytes[start..]
            .iter()
            .take_while(|byte| byte.is_ascii_alphanumeric() || **byte == b'_');
        end = start + part.count();
    }
}
