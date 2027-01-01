//! Holds the crate to what the TypeScript version answered. See record.ts.

use std::sync::Arc;

use repaint_responses::{
    ACTIONS, Format, Kind, Object, Rendered, RenderedText, Skipped, VariableGroup, Variables,
    break_mass_mentions, compile, decode_action, definition, share_text_budget,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Recorded {
    definitions: Arc<VariableGroup>,
    actions: Value,
    cases: Vec<Case>,
    mentions: Vec<(String, String)>,
    budgets: Vec<(usize, usize, [String; 3], [String; 3])>,
    decoded: Vec<(String, Value)>,
}

#[derive(Deserialize)]
struct Case {
    template: Object,
    key: Option<String>,
    #[serde(default)]
    values: Object,
    #[serde(default)]
    without: Vec<String>,
    #[serde(default)]
    format: Format,
    answer: Value,
}

#[test]
fn matches_the_typescript_version() {
    // REPAINT_RECORDED compares another recording, such as one of many random templates.
    let recorded = match std::env::var("REPAINT_RECORDED") {
        Ok(path) => std::fs::read_to_string(path).unwrap(),
        Err(_) => include_str!("recorded.json").to_owned(),
    };
    let recorded: Recorded = serde_json::from_str(&recorded).unwrap();
    let variables = Variables::new(vec![recorded.definitions]);

    let mut wrong = 0;
    for case in &recorded.cases {
        let answer = match &case.key {
            Some(key) => answer(case, &definition(key).unwrap().variables),
            None => answer(case, &variables),
        };
        if !is_same(&answer, &case.answer) {
            wrong += 1;
            if wrong <= 10 {
                let template = Value::Object(case.template.clone()).to_string();
                eprintln!(
                    "{template:.600}\n  is {answer:.600}\n  not {:.600}\n",
                    case.answer
                );
            }
        }
    }

    assert_eq!(wrong, 0, "of {} cases differ", recorded.cases.len());

    assert_eq!(serde_json::to_value(ACTIONS).unwrap(), recorded.actions);

    for (text, expected) in &recorded.mentions {
        assert_eq!(break_mass_mentions(text), *expected);
    }

    for (budget, most, texts, expected) in &recorded.budgets {
        assert_eq!(
            share_text_budget(texts.each_ref().map(String::as_str), *budget, *most),
            *expected
        );
    }

    for (id, expected) in &recorded.decoded {
        let decoded = match decode_action(id) {
            Some((action, target)) => json!({ "action": action.id, "target": target }),
            None => Value::Null,
        };
        assert_eq!(decoded, *expected, "{id}");
    }
}

fn answer(case: &Case, variables: &Variables) -> Value {
    let mut values = variables.examples();
    values.extend(case.values.clone());

    for name in &case.without {
        values.shift_remove(name);
    }

    let compiled = match compile(&case.template, variables, Kind::Normal, case.format, true) {
        Ok(compiled) => compiled,
        Err(error) => return json!({ "error": { "message": error.message, "path": error.path } }),
    };
    let skipped = |reason| match reason {
        Skipped::Disabled => json!({ "status": "skipped", "reason": "disabled" }),
        Skipped::Empty => json!({ "status": "skipped", "reason": "empty" }),
    };

    if case.format == Format::Text {
        return match compiled.render_text(&values) {
            Ok(RenderedText::Ready(text)) => json!({ "status": "ready", "text": text }),
            Ok(RenderedText::Skipped(reason)) => skipped(reason),
            Ok(RenderedText::Invalid(issue)) => json!({ "status": "invalid", "issue": issue }),
            Err(error) => json!({ "throws": error.to_string() }),
        };
    }

    match compiled.render(&values) {
        Ok(Rendered::Ready {
            body,
            shortened: true,
        }) => {
            json!({ "status": "ready", "body": body, "shortened": true })
        }
        Ok(Rendered::Ready { body, .. }) => json!({ "status": "ready", "body": body }),
        Ok(Rendered::Skipped(reason)) => skipped(reason),
        Ok(Rendered::Invalid(issue)) => json!({ "status": "invalid", "issue": issue }),
        Err(error) => json!({ "throws": error.to_string() }),
    }
}

/// Whether two answers match, where 1 and 1.0 are the same number as they are in JavaScript.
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
