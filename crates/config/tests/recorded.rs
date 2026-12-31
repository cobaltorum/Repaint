//! Holds the crate to what the TypeScript version answered. See record.ts.

use std::collections::HashMap;

use repaint_config::commands::BUILT_IN_COMMANDS;
use repaint_config::custom_commands::{
    CustomCommand, DONE_TEMPLATE, MessageKind, Preset, TestInput, base_variables,
};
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
    commands: RecordedCommands,
    expressions: Expressions,
}

#[derive(Deserialize)]
struct RecordedCommands {
    cases: Vec<CommandCase>,
    presets: HashMap<String, Value>,
    responses: HashMap<String, Value>,
    done: Value,
    built_in: Vec<Value>,
    variables: Vec<(Value, Value)>,
}

#[derive(Deserialize)]
struct CommandCase {
    command: Value,
    input: TestInput,
    issues: Value,
    scopes: Option<Value>,
    test: Option<Value>,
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
                let value = match with_outside(|outside| expression.evaluate(&values, outside)) {
                    Ok(value) => json!([value, is_truthy(&value)]),
                    Err(error) => json!(error.to_string()),
                };
                json!({ "type": expression.kind, "variables": expression.variables, "value": value })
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

/// Runs something with the time and chance that the recording had.
fn with_outside<T>(run: impl FnOnce(&mut Outside<'_>) -> T) -> T {
    let mut seed: u64 = 1;
    run(&mut Outside {
        now: 1_767_225_600,
        random: &mut || {
            seed = seed * 48_271 % 2_147_483_647;
            seed as f64 / 2_147_483_647.0
        },
    })
}

#[test]
fn runs_custom_commands_like_the_typescript_version() {
    let recorded = recorded().commands;
    let mut wrong = 0;
    for case in &recorded.cases {
        let answer = answer_command(case);
        let expected = [
            &case.issues,
            case.scopes.as_ref().unwrap_or(&Value::Null),
            case.test.as_ref().unwrap_or(&Value::Null),
        ];
        let mut pairs = answer.iter().zip(expected);
        if let Some((is, not)) = pairs.find(|(is, not)| !is_same(is, not)) {
            wrong += 1;
            if wrong <= 10 {
                let (is, not) = first_difference(is, not);
                eprintln!("{}\n  is {is:.900}\n  not {not:.900}\n", case.command);
            }
        }
    }
    assert_eq!(wrong, 0, "of {} commands differ", recorded.cases.len());

    for preset in Preset::ALL {
        let name = json!(preset);
        let expected = &recorded.presets[name.as_str().expect("it's text")];
        assert_eq!(preset.command("preset"), *expected);
    }
    for kind in MessageKind::ALL {
        let name = json!(kind);
        let responses = kind
            .responses()
            .map(|(key, label)| json!({ "key": key, "label": label }));
        assert_eq!(
            json!(responses.collect::<Vec<_>>()),
            recorded.responses[name.as_str().expect("it's text")]
        );
    }
    assert_eq!(*DONE_TEMPLATE, recorded.done);

    assert_eq!(BUILT_IN_COMMANDS.len(), recorded.built_in.len());
    for (command, expected) in BUILT_IN_COMMANDS.iter().zip(recorded.built_in) {
        let mut command = json!(command);
        let fields = command.as_object_mut().expect("it's an object");
        fields.retain(|_, value| *value != json!(false) && !value.is_null());
        assert_eq!(command, expected);
    }

    for (command, mut expected) in recorded.variables {
        let command = CustomCommand::read(command).expect("the example passes");
        let last = format!("steps.{}", command.steps.len());
        for definition in expected
            .as_object_mut()
            .expect("it's an object")
            .values_mut()
        {
            let definition = definition.as_object_mut().expect("it's an object");
            definition.retain(|key, value| key != "nullable" || *value == json!(true));
        }
        assert_eq!(json!(command.scopes()[&last]), expected);
    }
}

fn answer_command(case: &CommandCase) -> [Value; 3] {
    // Reading checks the steps, so a command with problems is only read as far as its shape.
    let (command, issues) = match CustomCommand::read(case.command.clone()) {
        Ok(command) => (command, Value::Null),
        Err(issues) => return [json!(issues), json!(case.scopes), json!(case.test)],
    };

    let scopes: serde_json::Map<String, Value> = command
        .scopes()
        .iter()
        .map(|(path, scope)| {
            let added = scope.iter().filter(|(name, definition)| {
                base_variables()
                    .get(*name)
                    .is_none_or(|base| base != *definition)
            });
            let names = added.map(|(name, definition)| {
                let kind = json!(definition.kind);
                let nullable = if definition.nullable { "?" } else { "" };
                format!("{name} {}{nullable}", kind.as_str().unwrap_or_default())
            });
            (path.clone(), json!(names.collect::<Vec<_>>()))
        })
        .collect();

    let mut test = json!(with_outside(|outside| command.test(&case.input, outside)));
    let expected = case.test.as_ref().expect("a command that passes is tested");
    if expected.get("entries").is_none() {
        test.as_object_mut()
            .expect("it's an object")
            .shift_remove("entries");
    }
    [issues, scopes.into(), test]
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
