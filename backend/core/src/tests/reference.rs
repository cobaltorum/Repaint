//! Keeps what the website's docs list in step with the code. To write it again:
//! `UPDATE_REFERENCE=1 cargo test -p repaint-core reference`.

use std::{env, fs, path::Path};

use indexmap::IndexSet;
use repaint_config::{
    AUTOMOD_VARIABLES, Guild,
    commands::BUILT_IN_COMMANDS,
    custom_commands::base_variables,
    detection::{
        CASE_VARIABLES, CONTENT_KINDS, MEMBER_VARIABLES, REPORT_KINDS, RISK_KINDS, SCAN_VARIABLES,
        SIGNAL_VARIABLES,
    },
    initial,
    tiers::{Limit, Tier, format_bytes},
};
use repaint_responses::{VariableGroup, definitions, is_user_response, variable_group};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    commands,
    lib::handling::{registration::guild_registration, *},
};

#[test]
fn reference_is_up_to_date() {
    let folder = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../frontend/website/src/docs/reference"
    );
    let parts = [
        ("commands", commands()),
        ("limits", limits()),
        ("signals", signals()),
        ("variables", variables()),
        ("responses", responses()),
    ];

    for (name, value) in parts {
        let path = Path::new(folder).join(format!("{name}.json"));
        if env::var_os("UPDATE_REFERENCE").is_some() {
            fs::write(&path, format!("{value}\n")).unwrap();
        }
        let saved = fs::read_to_string(&path).unwrap();
        let saved = serde_json::from_str::<Value>(&saved).unwrap();
        assert!(saved == value, "{name}.json is out of date");
    }
}

fn commands() -> Value {
    let settings = initial::<Guild>();
    let commands = BUILT_IN_COMMANDS.iter().map(|known| {
        let command = commands::ALL
            .iter()
            .find(|command| command.name == known.name)
            .unwrap();
        let any = AnyCommand::BuiltIn(command);
        let registration = guild_registration(&any, &settings);
        let flags = command
            .flags
            .iter()
            .map(|flag| json!({ "keys": flag.keys, "takesValue": flag.takes_value }));

        json!({
            "name": command.name,
            "description": command.description,
            "aliases": known.aliases,
            "isOffByDefault": known.is_off_by_default,
            "feature": known.feature,
            "menu": known.menu,
            "isMessage": command.on_message.is_some(),
            "permissions": permissions(&registration["default_member_permissions"]),
            "slashUsage": usage(&any, &settings, "!", false),
            "messageUsage": usage(&any, &settings, "!", true),
            "options": options(&registration["options"]),
            "flags": flags.collect::<Vec<_>>(),
            "examples": command.examples,
        })
    });

    commands.collect()
}

/// The permissions' names as Discord's docs in JavaScript write them, such as `BanMembers`.
fn permissions(bits: &Value) -> Vec<String> {
    let bits = bits.as_str().map_or(0, |bits| bits.parse().unwrap());
    let permissions = Permissions::from_bits_truncate(bits);
    let words = |name: &str| {
        name.split('_')
            .map(|word| format!("{}{}", &word[..1], word[1..].to_lowercase()))
            .collect()
    };

    permissions
        .iter_names()
        .map(|(name, _)| words(name))
        .collect()
}

/// A command's options, with a subcommand's inside it.
fn options(list: &Value) -> Value {
    let list = list.as_array().into_iter().flatten().map(|option| {
        let mut shown = json!({
            "name": option["name"],
            "description": option["description"],
            "type": option["type"],
            "required": option["required"] == true,
        });

        if let Some(choices) = option["choices"].as_array() {
            shown["choices"] = choices
                .iter()
                .map(|choice| choice["name"].clone())
                .collect();
        }

        if option.get("options").is_some() {
            shown["options"] = options(&option["options"]);
        }

        shown
    });

    list.collect()
}

fn limits() -> Value {
    let limits = Limit::ALL.iter().map(|limit| {
        let definition = limit.definition();
        let is_bytes = definition.unit == "bytes";
        let values = Tier::ALL.map(|tier| match limit.on(tier) {
            bytes if is_bytes => format_bytes(bytes),
            value => group_digits(value),
        });

        json!({
            "key": limit.key(),
            "label": definition.label,
            "unit": if is_bytes { "" } else { definition.unit },
            "values": values,
        })
    });

    limits.collect()
}

/// Writes a number with commas between its thousands.
fn group_digits(value: i64) -> String {
    let digits = value.to_string();
    let groups = digits
        .as_bytes()
        .rchunks(3)
        .rev()
        .map(|group| String::from_utf8_lossy(group));
    groups.collect::<Vec<_>>().join(",")
}

fn signals() -> Value {
    let risks = RISK_KINDS.iter().map(|(_, kind)| kind);
    let kinds = CONTENT_KINDS
        .iter()
        .chain(&REPORT_KINDS)
        .chain(risks)
        .map(|kind| {
            json!({
                "kind": kind.kind,
                "label": kind.label,
                "source": kind.source,
                "weight": kind.weight,
                "minConfidence": 0,
                "hours": kind.expires_after / 3_600_000,
            })
        });

    kinds.collect()
}

fn variables() -> Value {
    json!({
        "common": list(variable_group("common").unwrap()),
        "command": list(base_variables()),
        "automod": list(&AUTOMOD_VARIABLES.merged()),
        "signal": list(&SIGNAL_VARIABLES),
        "case": list(&CASE_VARIABLES),
        "member": list(&MEMBER_VARIABLES),
        "scan": list(&SCAN_VARIABLES),
    })
}

fn list(group: &VariableGroup) -> Vec<Value> {
    let variables = group.iter().map(|(name, definition)| {
        json!({
            "name": name,
            "type": definition.kind,
            "description": definition.description,
            "isNullable": definition.nullable,
        })
    });

    variables.collect()
}

/// Most responses share their variables, so each is written once and referred to by its place.
fn responses() -> Value {
    let common = variable_group("common").unwrap();
    let mut shared = IndexSet::new();
    let mut responses = Vec::new();
    for (key, definition) in definitions()
        .iter()
        .filter(|(key, _)| !is_user_response(key))
    {
        let mut variables = definition.variables.merged();
        variables.retain(|name, _| !common.contains_key(name));
        let places = list(&variables)
            .into_iter()
            .map(|variable| shared.insert_full(variable.to_string()).0);
        responses.push(json!({
            "key": key,
            "label": definition.label,
            "type": definition.kind,
            "variables": places.collect::<Vec<_>>(),
        }));
    }

    let shared = shared
        .iter()
        .map(|variable| serde_json::from_str::<Value>(variable).unwrap());

    json!({ "variables": shared.collect::<Vec<_>>(), "responses": responses })
}
