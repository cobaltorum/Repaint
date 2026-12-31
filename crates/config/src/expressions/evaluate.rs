use repaint_responses::Object;
use repaint_text::{format_number, length, trim};
use serde_json::Value;
use thiserror::Error;

use super::parse::{Node, Operator};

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
pub(super) enum Operand {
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
    pub(super) fn is_truthy(&self) -> bool {
        match self {
            Self::Empty => false,
            Self::Boolean(value) => *value,
            Self::Number(value) => *value != 0.0 && !value.is_nan(),
            Self::Text(value) => !trim(value).is_empty(),
            Self::List(items) => !items.is_empty(),
        }
    }

    /// The number it holds. Types were checked, so anything else is a variable that's missing.
    pub(super) fn number(&self) -> f64 {
        match self {
            Self::Number(value) => *value,
            _ => 0.0,
        }
    }

    pub(super) fn text(&self) -> String {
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
    pub(super) fn items(&self) -> Vec<String> {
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
pub(super) fn join(items: impl IntoIterator<Item = impl AsRef<str>>, separator: &str) -> String {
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
    pub(super) fn evaluate(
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
    let (first, second) = (left.number(), right.number());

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
