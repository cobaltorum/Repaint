//! Conditions on who wrote a message and where, which are checked before anything is sent to Jev.

use super::variables::SCAN_VARIABLES;
use crate::expressions::{self, Expression, ExpressionError, Type};
use crate::rules::{Issues, Rule, text};

/// A condition that has to hold for something to be scanned. Empty always scans it.
pub(super) fn scan_condition() -> Rule {
    text()
        .trim()
        .at_most(expressions::MAX_LENGTH)
        .check(|condition: &String, issues| check(condition, issues))
        .default("")
}

pub fn compile(condition: &str) -> Result<Expression, ExpressionError> {
    let resolve = |name: &str| {
        let definition = SCAN_VARIABLES.get(name)?;
        Some(Type::of_variable(definition))
    };
    Expression::compile(condition, resolve)
}

fn check(condition: &str, issues: &mut Issues) {
    if condition.is_empty() {
        return;
    }
    if let Err(error) = compile(condition) {
        issues.add([], error.message);
    }
}
