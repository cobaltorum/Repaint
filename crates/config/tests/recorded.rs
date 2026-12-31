//! Holds the crate to what the TypeScript version answered. See record.ts.

use std::collections::HashMap;

use repaint_config::expressions::{Expression, Outside, Type, function_names, is_truthy};
use repaint_config::instance::Instance;
use repaint_config::thresholds::THRESHOLD_VARIABLES;
use repaint_config::tiers::{Limit, format_bytes};
use repaint_config::user::User;
use repaint_config::{Guild, Settings, initial, revision};
use repaint_responses::{Object, VariableDefinition};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recorded {
    defaults: Value,
    cases: Vec<Case>,
    revisions: Vec<(Value, String)>,
    limits: HashMap<String, Value>,
    bytes: Vec<(i64, String)>,
    threshold_variables: Value,
    expressions: Expressions,
}

#[derive(Deserialize)]
struct Expressions {
    names: Value,
    scope: HashMap<String, VariableDefinition>,
    values: Object,
    cases: Vec<(String, Value)>,
}

#[derive(Deserialize)]
struct Case {
    schema: String,
    field: String,
    settings: Value,
    answer: Value,
}

fn recorded() -> Recorded {
    // REPAINT_RECORDED compares another recording, such as one of many random settings.
    let recorded = match std::env::var("REPAINT_RECORDED") {
        Ok(path) => std::fs::read_to_string(path).expect("the recording exists"),
        Err(_) => include_str!("recorded.json").to_owned(),
    };
    serde_json::from_str(&recorded).expect("the recording is whole")
}

#[test]
fn matches_the_typescript_version() {
    let recorded = recorded();

    let mut wrong = 0;
    for case in &recorded.cases {
        let answer = match case.schema.as_str() {
            "guild" => answer::<Guild>(case),
            "instance" => answer::<Instance>(case),
            _ => answer::<User>(case),
        };
        if !is_same(&answer, &case.answer) {
            wrong += 1;
            if wrong <= 10 {
                let (is, not) = first_difference(&answer, &case.answer);
                eprintln!(
                    "{}: {:.300}\n  is {is:.600}\n  not {not:.600}\n",
                    case.field,
                    case.settings.to_string()
                );
            }
        }
    }
    assert_eq!(wrong, 0, "of {} cases differ", recorded.cases.len());

    let defaults = json!({ "guild": initial::<Guild>(), "user": initial::<User>() });
    assert!(is_same(&defaults, &recorded.defaults), "{defaults}");
    for (settings, expected) in &recorded.revisions {
        assert_eq!(revision(settings), *expected, "{settings}");
    }
    for (size, expected) in &recorded.bytes {
        assert_eq!(format_bytes(*size), *expected);
    }
    assert_eq!(
        serde_json::to_value(THRESHOLD_VARIABLES.merged()).unwrap(),
        recorded.threshold_variables
    );

    assert_eq!(Limit::ALL.len(), recorded.limits.len());
    for limit in Limit::ALL {
        let mut definition = serde_json::to_value(limit.definition()).unwrap();
        definition["ceiling"] = json!(limit.has_ceiling().then(|| limit.ceiling()));
        definition["message"] = json!(limit.definition().values.map(|value| limit.message(value)));
        assert_eq!(definition, recorded.limits[limit.key()]);
    }
}

fn answer<T: Settings>(case: &Case) -> Value {
    let mut settings = match T::read(case.settings.clone()) {
        Ok(settings) => serde_json::to_value(settings).expect("settings are JSON"),
        Err(issues) => return json!({ "issues": issues }),
    };
    json!({ "value": settings[&case.field].take() })
}

#[test]
fn runs_expressions_like_the_typescript_version() {
    let Expressions {
        names,
        scope,
        values,
        cases,
    } = recorded().expressions;
    assert_eq!(json!(function_names().collect::<Vec<_>>()), names);

    let mut wrong = 0;
    for (source, expected) in &cases {
        let resolve = |name: &str| scope.get(name).map(Type::of_variable);
        let answer = match Expression::compile(source, resolve) {
            Err(error) => json!(error),
            Ok(expression) => {
                // record.ts replaces the time and chance with the same numbers.
                let mut seed: u64 = 1;
                let mut outside = Outside {
                    now: 1_767_225_600,
                    random: &mut || {
                        seed = seed * 48_271 % 2_147_483_647;
                        seed as f64 / 2_147_483_647.0
                    },
                };
                json!({
                    "type": expression.kind,
                    "variables": expression.variables,
                    "value": match expression.evaluate(&values, &mut outside) {
                        Ok(value) => json!([value, is_truthy(&value)]),
                        Err(error) => json!(error.to_string()),
                    },
                })
            }
        };
        if !is_same(&answer, expected) {
            wrong += 1;
            if wrong <= 10 {
                eprintln!("{source}\n  is {answer}\n  not {expected}\n");
            }
        }
    }
    assert_eq!(wrong, 0, "of {} expressions differ", cases.len());
}

/// The first parts of two answers that differ.
fn first_difference(left: &Value, right: &Value) -> (String, String) {
    let parts: Vec<(&Value, &Value)> = match (left, right) {
        (Value::Array(left), Value::Array(right)) => left.iter().zip(right).collect(),
        (Value::Object(left), Value::Object(right)) => left
            .iter()
            .filter_map(|(key, value)| Some((value, right.get(key)?)))
            .collect(),
        _ => Vec::new(),
    };
    match parts.iter().find(|(left, right)| !is_same(left, right)) {
        Some((left, right)) => first_difference(left, right),
        None => (left.to_string(), right.to_string()),
    }
}

/// Whether two answers match, where 1 and 1.0 are the same number as they are in JavaScript. The
/// database doesn't keep the order of keys, so it can differ.
fn is_same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| is_same(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .all(|(key, value)| right.get(key).is_some_and(|other| is_same(value, other)))
        }
        _ => left == right,
    }
}
