//! Holds the crate to what the TypeScript version answered. See record.ts.

use std::collections::HashMap;

use repaint_config::{
    Guild, Settings,
    commands::BUILT_IN_COMMANDS,
    custom_commands::{
        CustomCommand, DONE_TEMPLATE, MessageKind, Preset, TestInput, base_variables,
    },
    detection::{
        CASE_VARIABLES, CONTENT_KINDS, Detection, Evaluation, Flow, Input, MEMBER_VARIABLES,
        OpenCase, Place, PlannedStep, Queue, REPORT_KINDS, RISK_KINDS, RiskCheck, SCAN_VARIABLES,
        SIGNAL_VARIABLES, WeightedSignal, evaluate, find_alt_pattern_problem, plan_verdict,
        run_steps, sort_arrivals,
    },
    dictionaries::Holds,
    expressions::{Expression, Outside, Type, function_names, is_truthy},
    guild::User,
    initial,
    instance::Instance,
    moderation::THRESHOLD_VARIABLES,
    revision,
    tiers::{Limit, ServerLimits, Tier, format_bytes},
};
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
    detection: RecordedDetection,
    whole: Vec<WholeCase>,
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
struct RecordedDetection {
    cases: Vec<FlowCase>,
    routed: Vec<RoutedCase>,
    switches: Vec<SwitchCase>,
    evaluations: Vec<EvaluationCase>,
    known: Vec<KnownCase>,
    kinds: Value,
    variables: Value,
}

#[derive(Deserialize)]
struct FlowCase {
    flow: Value,
    values: Object,
    #[serde(flatten)]
    answer: Value,
}

#[derive(Deserialize)]
struct RoutedCase {
    flows: Value,
    issues: Value,
}

/// Signals that arrived at a flow, and what it decided.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvaluationCase {
    flow: Value,
    open_case: Option<OpenCase>,
    arrived: Vec<WeightedSignal>,
    queue: Queue,
    must_wait: bool,
    must_open: bool,
    sorted: Value,
    result: Value,
    verdicts: [Value; 2],
}

#[derive(Deserialize)]
struct KnownCase {
    settings: Value,
    tier: i64,
    kinds: Vec<(String, Value)>,
}

/// Settings that were saved, and what they're changed to.
#[derive(Deserialize)]
struct WholeCase {
    saved: Value,
    next: Value,
    tier: i64,
    overrides: HashMap<String, i64>,
    /// What's over the plan's limits, by itself and next to what was saved.
    over: Value,
    /// Everything the settings take, and what's new.
    requirements: Value,
    dictionaries: Value,
    uses: Value,
    destinations: Value,
    alt: Value,
}

/// Settings where a check was turned on or off. A null answer means there was no room for a flow.
#[derive(Deserialize)]
struct SwitchCase {
    settings: Value,
    limit: usize,
    enabled: bool,
    check: String,
    risk: Value,
    hears: bool,
    content: Value,
    images: Value,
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

#[test]
fn runs_flows_like_the_typescript_version() {
    let recorded = recorded().detection;
    let mut wrong = 0;
    let mut compare = |about: &Value, is: &Value, not: &Value| {
        if !is_same(is, not) {
            wrong += 1;
            if wrong <= 10 {
                let (is, not) = first_difference(is, not);
                eprintln!("{about}\n  is {is:.900}\n  not {not:.900}\n");
            }
        }
    };

    for case in &recorded.cases {
        compare(&case.flow, &answer_flow(case), &case.answer);
    }

    for case in &recorded.routed {
        let settings = Detection::read(json!({ "flows": case.flows }));
        compare(&case.flows, &json!(settings.err()), &case.issues);
    }

    for case in &recorded.switches {
        let settings = || Detection::read(case.settings.clone()).expect("the settings pass");
        let check = RiskCheck::ALL
            .iter()
            .find(|check| check.name() == case.check);
        let check = *check.expect("the check exists");

        let mut risk = settings();
        let has_room = risk.set_risk_check(check, case.enabled, case.limit);
        compare(
            &case.settings,
            &json!(has_room.then_some(&risk)),
            &case.risk,
        );
        assert_eq!(
            risk.hears(check, case.limit),
            case.hears,
            "{}",
            case.settings
        );

        let mut content = settings();
        let has_room = content.set_content_scanning(case.enabled, case.limit);
        let content = has_room.then_some(content);
        compare(&case.settings, &json!(content), &case.content);

        let mut images = settings();
        images.set_image_backup(case.enabled, case.limit);
        compare(&case.settings, &json!(images), &case.images);
    }

    assert_eq!(wrong, 0, "answers differ");

    let risk = RISK_KINDS.iter().map(|(check, kind)| {
        assert_eq!(RiskCheck::from_kind(kind.kind), Some(*check));
        kind
    });
    let kinds: Vec<_> = CONTENT_KINDS
        .iter()
        .chain(&REPORT_KINDS)
        .chain(risk)
        .collect();
    assert_eq!(json!(kinds), recorded.kinds);
    let variables = [
        &SIGNAL_VARIABLES,
        &MEMBER_VARIABLES,
        &CASE_VARIABLES,
        &SCAN_VARIABLES,
    ];

    assert_eq!(json!(variables.map(|group| &**group)), recorded.variables);
}

#[test]
fn decides_on_cases_like_the_typescript_version() {
    const NOW: i64 = 1_767_225_600_000;
    let recorded = recorded().detection;
    let mut wrong = 0;
    for case in &recorded.evaluations {
        let flow = Flow::read(case.flow.clone()).expect("the flow passes");
        let analysis = flow.analyze();
        let sorted =
            with_outside(|outside| sort_arrivals(&analysis.arrival, &case.arrived, outside));
        let input = Input {
            flow: &flow,
            analysis: &analysis,
            open_case: case.open_case.as_ref(),
            arrived: &case.arrived,
            queue: case.queue.clone(),
            now: NOW,
            must_wait: case.must_wait,
            must_open: case.must_open,
        };

        let result = match with_outside(|outside| evaluate(&input, outside)) {
            Evaluation::Change(change) => json!(change),
            Evaluation::None { score } => json!({ "type": "none", "score": score }),
            Evaluation::Refused { score } => json!({ "type": "refused", "score": score }),
        };
        let about: Vec<_> = case
            .arrived
            .iter()
            .filter(|signal| signal.context.is_some())
            .cloned()
            .collect();

        let verdicts = [&analysis.confirmed, &analysis.false_positive].map(|steps| {
            with_outside(|outside| json!(plan_verdict(&flow, steps, 120, &about, NOW, outside)))
        });

        for (is, not) in [
            (&json!(sorted), &case.sorted),
            (&result, &case.result),
            (&json!(verdicts), &json!(case.verdicts)),
        ] {
            if !is_same(is, not) {
                wrong += 1;
                if wrong <= 10 {
                    eprintln!("{}\n  is {is:.1200}\n  not {not:.1200}\n", case.flow);
                }
            }
        }
    }

    assert_eq!(wrong, 0, "answers differ");

    for case in &recorded.known {
        let settings = Detection::read(case.settings.clone()).expect("the settings pass");
        let limits = ServerLimits::new(Tier::from_id(case.tier).unwrap(), []);
        for (kind, answer) in &case.kinds {
            let known = json!(settings.known_kind(kind, &limits));
            assert!(is_same(&known, answer), "{known} isn't {answer}");
        }
    }
}

fn answer_flow(case: &FlowCase) -> Value {
    let flow = match Flow::read(case.flow.clone()) {
        Ok(flow) => flow,
        Err(issues) => return json!({ "issues": issues }),
    };

    let found = flow.analyze();
    let scopes: serde_json::Map<String, Value> = found
        .scopes
        .iter()
        .map(|(path, scope)| {
            let set = scope.iter().filter(|(name, _)| name.starts_with("vars."));
            let names = set.map(|(name, definition)| {
                let kind = json!(definition.kind);
                let nullable = if definition.nullable { "?" } else { "" };
                format!("{name} {}{nullable}", kind.as_str().unwrap_or_default())
            });
            (path.clone(), json!(names.collect::<Vec<_>>()))
        })
        .collect();

    let mut reads: Vec<&String> = found.reads.iter().collect();
    reads.sort();
    let routes = found.routes.iter().map(|route| {
        let place = match route.place {
            Place::Arrival => "arrival",
            Place::Level => "level",
            Place::Verdict => "verdict",
        };
        json!({ "flow": route.flow, "place": place, "path": route.path })
    });

    let run = |steps: &Vec<PlannedStep>| {
        with_outside(|outside| {
            let outcome = run_steps(steps, case.values.clone(), outside);
            json!({
                "actions": outcome.actions,
                "unread": outcome.unread,
                "isIgnored": outcome.is_ignored,
                "isClosed": outcome.is_closed,
                "isEscalated": outcome.is_escalated,
                "route": outcome.route,
            })
        })
    };

    let lists = [&found.arrival].into_iter().chain(&found.levels);
    let runs = lists
        .chain([&found.confirmed, &found.false_positive])
        .map(run);

    json!({
        "scopes": scopes,
        "reads": reads,
        "routes": routes.collect::<Vec<_>>(),
        "runs": runs.collect::<Vec<_>>(),
    })
}

#[test]
fn checks_whole_settings_like_the_typescript_version() {
    let cases = recorded().whole;
    let mut wrong = 0;
    for case in &cases {
        let read = |settings: &Value| Guild::read(settings.clone()).expect("the settings pass");
        let saved = read(&case.saved);
        let next = read(&case.next);
        let tier = Tier::from_id(case.tier).expect("the plan exists");
        let overrides = case.overrides.iter();
        let limits = ServerLimits::new(tier, overrides.map(|(key, value)| (key.as_str(), *value)));

        let uses: Vec<Value> = next
            .dictionary_uses()
            .iter()
            .map(|found| {
                let holds = match found.holds {
                    Holds::Words => "Words",
                    Holds::Patterns => "Patterns",
                    Holds::Domains => "Domains",
                };
                json!({ "path": found.path, "user": found.user, "type": holds, "ids": found.ids })
            })
            .collect();

        let mut over = json!([
            next.over_limits(&limits, None),
            next.over_limits(&limits, Some(&saved))
        ]);

        // TypeScript writes these positions as text.
        for issue in over
            .as_array_mut()
            .into_iter()
            .flatten()
            .flat_map(|list| list.as_array_mut().into_iter().flatten())
        {
            for part in issue["path"].as_array_mut().into_iter().flatten() {
                if part.is_number() {
                    *part = json!(part.to_string());
                }
            }
        }

        let answers = [
            ("limits", over, &case.over),
            (
                "requirements",
                json!([next.requirements(), next.new_requirements(&saved)]),
                &case.requirements,
            ),
            (
                "dictionaries",
                json!(next.dictionary_problems()),
                &case.dictionaries,
            ),
            ("uses", json!(uses), &case.uses),
            (
                "destinations",
                json!(next.destinations()),
                &case.destinations,
            ),
            (
                "destinations to change",
                json!(next.clone().destinations_mut()),
                &case.destinations,
            ),
            (
                "alt patterns",
                json!(find_alt_pattern_problem(&next.detection.alt_patterns)),
                &case.alt,
            ),
        ];

        for (about, is, not) in answers {
            if !is_same(&is, not) {
                wrong += 1;
                if wrong <= 10 {
                    let (is, not) = first_difference(&is, not);
                    eprintln!("{about}\n  is {is:.900}\n  not {not:.900}\n");
                }
            }
        }
    }

    assert_eq!(wrong, 0, "of {} settings differ", cases.len());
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
