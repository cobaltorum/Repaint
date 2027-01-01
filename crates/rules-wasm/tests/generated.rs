//! Keeps `packages/rules/src/Generated.ts` the same as what it's made from. To write it again:
//!
//! ```sh
//! UPDATE_RULES=1 cargo test -p repaint-rules
//! ```

use std::fs;

use repaint_config::{
    Guild, Settings,
    commands::BUILT_IN_COMMANDS,
    custom_commands::MessageKind,
    detection::{
        CASE_VARIABLES, CONTENT_FLOW, CUSTOM_KIND_PREFIX, FILTER_BYPASS, Flow, IMAGE_BACKUP,
        IMAGE_UNCHECKED, MEMBER_VARIABLES, MODERATION_FALLBACK, RESERVED_NAME, RISK_KINDS,
        SCAN_VARIABLES, SIGNAL_VARIABLES,
    },
    dictionaries::{MAX_DICTIONARIES, MAX_ENTRIES},
    guild::{MAX_LOG_CHANNELS, User},
    moderation::LockPermission,
    outline::Types,
    tiers::{Limit, MAX_MESSAGE_AGE_DAYS, StorageKind, Tier},
};
use repaint_responses::{ACTIONS, VariableGroup};
use repaint_rules::answer;
use serde_json::{Map, Value, json};

const FILE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/rules/src/Generated.ts"
);

#[test]
fn typescript_has_the_same_settings_and_limits() {
    let written = write();
    if std::env::var_os("UPDATE_RULES").is_some() {
        fs::write(FILE, &written).expect("the file can be written");
    }

    let saved = fs::read_to_string(FILE).unwrap_or_default();
    assert!(
        saved.replace("\r\n", "\n") == written,
        "run UPDATE_RULES=1 cargo test -p repaint-rules"
    );
}

fn write() -> String {
    let mut types = Types::default();
    for rule in [&Guild::rule(), &User::rule()] {
        types.add(rule);
    }

    let limits = Limit::ALL
        .iter()
        .map(|limit| (limit.key().to_owned(), json!(limit.definition())));
    let ceilings = Limit::ALL
        .iter()
        .filter(|limit| limit.has_ceiling())
        .map(|limit| (limit.key().to_owned(), json!(limit.ceiling())));
    let quotas = StorageKind::ALL
        .iter()
        .map(|kind| (text(json!(kind)), json!(kind.quota().key())));
    let tiers = Tier::ALL.map(|tier| json!({ "id": tier.id(), "name": tier.name() }));
    let commands = BUILT_IN_COMMANDS.iter().map(|command| {
        let mut command = json!(command);
        let fields = command.as_object_mut().expect("it's an object");
        fields.retain(|_, value| *value != json!(false) && !value.is_null());
        command
    });

    let risks = RISK_KINDS.iter().map(
        |(check, kind)| json!({ "check": check.name(), "kind": kind.kind, "label": kind.label }),
    );
    let actions = ACTIONS.iter().map(|action| {
        json!({
            "id": action.id,
            "label": action.label,
            "description": action.description,
            "target": action.target,
            "targetDefaultsToClicker": action.target_defaults_to_clicker,
            "placements": action.placements,
            "group": action.group,
        })
    });

    let constants = [
        ("TIERS", json!(tiers)),
        ("TIER_LIMITS", object(limits)),
        ("LIMIT_CEILINGS", object(ceilings)),
        ("STORAGE_QUOTA_LIMITS", object(quotas)),
        ("MAX_MESSAGE_AGE_DAYS", json!(MAX_MESSAGE_AGE_DAYS)),
        ("MAX_DICTIONARIES", json!(MAX_DICTIONARIES)),
        ("MAX_DICTIONARY_ENTRIES", json!(MAX_ENTRIES)),
        ("MAX_LOG_CHANNELS", json!(MAX_LOG_CHANNELS)),
        ("LOCK_PERMISSIONS", json!(LockPermission::ALL)),
        ("COMMAND_MESSAGE_KINDS", json!(MessageKind::ALL)),
        ("BUILT_IN_COMMANDS", commands.collect()),
        ("RESPONSE_ACTIONS", actions.collect()),
        ("RISK_KINDS", risks.collect()),
        ("FILTER_BYPASS_KIND", json!(FILTER_BYPASS)),
        ("MODERATION_FALLBACK_KIND", json!(MODERATION_FALLBACK)),
        ("IMAGE_BACKUP_KINDS", json!([IMAGE_BACKUP, IMAGE_UNCHECKED])),
        ("CUSTOM_SIGNAL_KIND_PREFIX", json!(CUSTOM_KIND_PREFIX)),
        (
            "RESERVED_CUSTOM_SIGNAL",
            json!({ "id": RESERVED_NAME.0, "name": RESERVED_NAME.1 }),
        ),
        ("CONTENT_FLOW_ID", json!(CONTENT_FLOW)),
        ("CONTENT_FLOW", json!(Flow::content())),
    ];

    let variables: [(&str, &VariableGroup); 4] = [
        ("SIGNAL_VARIABLES", &SIGNAL_VARIABLES),
        ("MEMBER_VARIABLES", &MEMBER_VARIABLES),
        ("CASE_VARIABLES", &CASE_VARIABLES),
        ("SCAN_VARIABLES", &SCAN_VARIABLES),
    ];

    let constants = constants
        .into_iter()
        .chain(variables.map(|(name, group)| (name, json!(group))))
        .map(|(name, value)| {
            let value = serde_json::to_string_pretty(&value).expect("it's JSON");
            format!("export const {name} = {value} as const;\n\n")
        });

    format!(
        "// Written by crates/rules-wasm/tests/generated.rs. Don't edit it.\n\nimport type {{ JsonObject }} from \"./Types.js\";\n\n{}{}",
        types.declarations(),
        constants.collect::<String>()
    )
}

fn object(entries: impl Iterator<Item = (String, Value)>) -> Value {
    Value::Object(entries.collect::<Map<_, _>>())
}

fn text(value: Value) -> String {
    value.as_str().expect("it's text").to_owned()
}

fn ask(name: &str, arguments: Value) -> Value {
    let answer = answer(&json!([name, arguments]).to_string());
    let mut answer: Value = serde_json::from_str(&answer).expect("the answer is JSON");
    assert!(answer.get("error").is_none(), "{name}: {answer}");
    answer["value"].take()
}

#[test]
fn answers_what_the_frontends_ask() {
    let guild = ask("checkGuild", json!([{}]))["value"].take();
    assert_eq!(guild, json!(repaint_config::initial::<Guild>()));
    let wrong = ask("checkGuild", json!([{ "highlights": 1 }]));
    assert_eq!(wrong["issues"][0]["path"], json!(["highlights"]));
    assert!(ask("checkUser", json!([{}]))["value"].is_object());
    assert!(
        ask("listFields", json!(["guild"]))
            .as_array()
            .is_some_and(|list| list.len() > 100)
    );

    assert_eq!(ask("findTemplateProblem", json!([guild])), Value::Null);
    let limits = json!({ "automod_rules": null });
    let problems = ask("findLimitProblems", json!([guild, guild, 0, limits]));
    assert_eq!(problems, json!([]));
    assert_eq!(
        ask("findBrokenPatterns", json!([["fine", "(", "a+"]])),
        json!([1])
    );

    let detection = &guild["detection"];
    let on = ask("setContentScanning", json!([detection, true, 5]));
    assert_eq!(ask("hasContentFlow", json!([on, 5])), json!(true));
    assert_eq!(
        ask("setContentScanning", json!([detection, true, 0])),
        Value::Null
    );
    let risk = ask("setRiskCheck", json!([detection, "young_account", true, 5]));
    assert_eq!(
        risk["risk_analysis"]["young_account"]["enabled"],
        json!(true)
    );

    let flow = &on["flows"][0];
    assert_eq!(ask("checkFlow", json!([flow])), json!({ "value": flow }));
    assert!(ask("receivesImageBackup", json!([flow])).is_boolean());
    assert!(ask("sendImageBackupTo", json!([on, "content"])).is_object());
    assert!(ask("setImageBackup", json!([on, true, 5])).is_object());

    assert_eq!(ask("checkScanCondition", json!([" "])), Value::Null);
    assert!(ask("checkScanCondition", json!(["nothing."])).is_string());
    let variables = json!({ "count": { "type": "number", "description": "", "example": 1 } });
    let expression = ask("checkExpression", json!(["count + 1", variables]));
    assert_eq!(expression["type"]["base"], json!("number"));
    assert!(ask("checkExpression", json!(["other", variables]))["problem"].is_string());

    let commands = ask("describeCommands", json!([]));
    for preset in commands["presets"].as_array().expect("it's a list") {
        let checked = ask("checkCommand", json!([preset["command"]]));
        assert_eq!(checked["issues"], json!([]), "{}", preset["name"]);
        assert!(checked["scopes"]["steps.0"].is_object());
    }

    let broken = ask(
        "checkCommand",
        json!([{ "name": "a", "steps": [{ "type": "No" }] }]),
    );
    assert_eq!(broken["scopes"], Value::Null);

    for response in ask("describeResponses", json!([]))
        .as_array()
        .expect("it's a list")
    {
        let values: Map<_, _> = response["variables"]
            .as_object()
            .expect("it's an object")
            .iter()
            .map(|(name, variable)| (name.clone(), variable["example"].clone()))
            .collect();

        let arguments = [
            &response["template"],
            &response["variables"],
            &json!(values),
            &response["format"],
        ];

        let preview = ask("preview", json!(arguments));
        assert_ne!(
            preview["status"], "invalid",
            "{}: {preview}",
            response["key"]
        );
    }

    assert!(ask("describeVariables", json!([]))["automod"].is_object());
}
