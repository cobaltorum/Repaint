//! The small language that custom commands and AI Auto Moderation use for conditions and values,
//! such as `steps.history.count > 3 && !contains(args.reason, "appeal")`.
//!
//! [`Expression::compile`] checks the types of everything in an expression, so what's left to go
//! wrong when it runs is a division by zero or too much text.

mod evaluate;
mod functions;
mod parse;

use repaint_responses::{Object, VariableDefinition, VariableType};
use repaint_text::{length, trim};
use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

pub use evaluate::{EvaluationError, Outside, is_truthy, to_text};
pub use functions::names as function_names;
use parse::{Node, Parser};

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
