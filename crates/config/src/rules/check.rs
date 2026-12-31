use repaint_text::{format_number, trim};
use serde_json::{Number, Value};

use super::run::Payload;
use super::{Check, Issue, Issues, Stops, Test};

/// The largest number JavaScript counts with exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

impl Check {
    pub(super) fn is_of_length(&self) -> bool {
        matches!(self.test, Test::AtLeastLong(_) | Test::AtMostLong(_))
    }

    pub(super) fn run(&self, payload: &mut Payload) {
        let Some(value) = &mut payload.value else {
            return;
        };

        let problem = match &self.test {
            Test::Custom(check) => {
                let mut issues = Issues::default();
                check(value, &mut issues);
                payload.issues.append(&mut issues.0);
                return;
            }
            Test::Refine(test, path) => {
                if !test(value) {
                    payload.issues.push(Issue {
                        path: path.clone(),
                        message: self.message.clone().unwrap_or_default(),
                        stops: Stops::Nothing,
                    });
                }
                return;
            }
            Test::AtLeastLong(_) | Test::AtMostLong(_) => self.length_problem(value),
            test => match value {
                Value::String(text) => check_text(test, text),
                Value::Number(number) => check_number(test, number.as_f64().unwrap_or_default()),
                _ => None,
            },
        };
        let Some(problem) = problem else {
            return;
        };

        let is_fraction = matches!(self.test, Test::Whole)
            && matches!(value, Value::Number(number) if !is_whole(number));
        let stops = if is_fraction {
            Stops::EveryCheck
        } else {
            Stops::Nothing
        };
        payload.add(self.message.clone().unwrap_or(problem), stops);
    }

    pub(super) fn is_most(&self) -> bool {
        matches!(self.test, Test::AtMostLong(_))
    }

    /// What's wrong with a value's length, as Zod words it.
    pub(super) fn length_problem(&self, value: &Value) -> Option<String> {
        let (of, length) = length_of(value)?;
        let problem = match self.test {
            Test::AtLeastLong(least) if length < least => {
                format!("Too small: expected {of} to have >={least} {}", unit(of))
            }
            Test::AtMostLong(most) if length > most => {
                format!("Too big: expected {of} to have <={most} {}", unit(of))
            }
            _ => return None,
        };
        Some(self.message.clone().unwrap_or(problem))
    }
}

fn check_text(test: &Test, text: &mut String) -> Option<String> {
    match test {
        Test::Trim => {
            let trimmed = trim(text);
            if trimmed.len() < text.len() {
                *text = trimmed.to_owned();
            }
            None
        }
        Test::Lowercase => {
            *text = text.to_lowercase();
            None
        }
        Test::Pattern(source, regex) => (!regex.is_match(text.as_str()))
            .then(|| format!("Invalid string: must match pattern /{source}/")),
        Test::Url => {
            let trimmed = trim(text);
            if url::Url::parse(trimmed).is_err() {
                return Some("Invalid URL".to_owned());
            }
            *text = trimmed.replace(['\t', '\n', '\r'], "");
            None
        }
        _ => None,
    }
}

fn check_number(test: &Test, number: f64) -> Option<String> {
    let (is_wrong, problem) = match test {
        Test::Whole if number.fract() != 0.0 => {
            return Some("Invalid input: expected int, received number".to_owned());
        }
        Test::Whole if number > 0.0 => (
            number > MAX_SAFE_INTEGER,
            "Too big: expected int to be <=9007199254740991".to_owned(),
        ),
        Test::Whole => (
            number < -MAX_SAFE_INTEGER,
            "Too small: expected int to be >=-9007199254740991".to_owned(),
        ),
        Test::Least(least) => (
            number < *least,
            format!(
                "Too small: expected number to be >={}",
                format_number(*least)
            ),
        ),
        Test::MoreThan(least) => (
            number <= *least,
            format!(
                "Too small: expected number to be >{}",
                format_number(*least)
            ),
        ),
        Test::Most(most) => (
            number > *most,
            format!("Too big: expected number to be <={}", format_number(*most)),
        ),
        _ => return None,
    };
    is_wrong.then_some(problem)
}

/// What a value is made of and how many it has. Characters are counted, not UTF-16 units.
pub(super) fn length_of(value: &Value) -> Option<(&'static str, usize)> {
    match value {
        Value::String(text) => Some(("string", text.chars().count())),
        Value::Array(items) => Some(("array", items.len())),
        _ => None,
    }
}

fn unit(of: &str) -> &'static str {
    if of == "string" {
        "characters"
    } else {
        "items"
    }
}

fn is_whole(number: &Number) -> bool {
    number.as_f64().is_some_and(|number| number.fract() == 0.0)
}

/// Writes 5.0 as 5, since JavaScript has one kind of number.
pub(super) fn whole_as_integer(number: &mut Number) {
    if let Some(value) = number.as_f64()
        && number.is_f64()
        && value.fract() == 0.0
        && value.abs() <= MAX_SAFE_INTEGER
    {
        *number = Number::from(value as i64);
    }
}

/// Writes a number as JavaScript does, where infinite ones turn into null.
pub(crate) fn json_number(number: f64) -> Value {
    Number::from_f64(number).map_or(Value::Null, |mut number| {
        whole_as_integer(&mut number);
        number.into()
    })
}
