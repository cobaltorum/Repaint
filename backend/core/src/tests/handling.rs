//! Commands from Discord's events to its answers. `recorded.json` holds what the TypeScript
//! version says about them; see `tests/record.ts`.

use std::{collections::HashSet, path::Path, sync::LazyLock, time::Duration};

use repaint_config::{Guild, Settings as _, initial};
use serde_json::{Value, json};
use twilight_model::id::Id;

use super::{CHANNEL, GUILD, ME, MODERATORS, app, message};
use crate::{
    arguments::{Arguments, parse_channel_id, parse_user_id},
    commands,
    events::handle_all,
    lib::{
        gateway::Event,
        handling::{registration::guild_registration, *},
    },
};

static RECORDED: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../tests/recorded.json")).unwrap());

const FLAGS: &[Flag] = &[
    Flag::switch(&["silent", "s"]),
    Flag::value(&["reason", "r"]),
    Flag {
        accepts: Some(|text| parse_user_id(text).is_some()),
        ..Flag::value(&["from"])
    },
];

#[test]
fn describes_commands_like_the_typescript_version() {
    let mut strict: Value = serde_json::to_value(initial::<Guild>()).unwrap();
    strict["infractions"]["defaults"]["mute_expiration"] = Value::Null;
    strict["lockdown"]["enforce_reason"] = true.into();
    strict["ban_requests"]["enforce_submission_reason"] = true.into();
    let strict = Guild::read(strict).unwrap();
    let recorded = RECORDED["commands"].as_array().unwrap();

    for command in commands::ALL {
        let known = recorded.iter().find(|known| known["name"] == command.name);
        let known = known.unwrap_or_else(|| panic!("{} is new", command.name));
        let flags = command.flags.iter();
        let flags = flags
            .map(|flag| json!({ "keys": flag.keys, "takesValue": flag.takes_value }))
            .collect::<Vec<_>>();
        let any = AnyCommand::BuiltIn(command);
        let usage = |settings: &Guild| {
            json!({
                "interaction": usage(&any, settings, "!", false),
                "message": usage(&any, settings, "!", true),
            })
        };
        let settings = initial::<Guild>();

        let ours = json!({
            "name": command.name,
            "aliases": command.default_aliases(),
            "description": command.description,
            "category": command.category,
            "examples": command.examples,
            "flags": flags,
            "messageUsage": command.message_usage,
            "acknowledgement": if command.answers_itself { "reply" } else { "defer" },
            "isDeveloper": false,
            "runsFromMessages": command.on_message.is_some(),
            "registration": guild_registration(&any, &settings),
            "strictRegistration": guild_registration(&any, &strict),
            "usage": usage(&settings),
            "strictUsage": usage(&strict),
        });
        for (field, value) in ours.as_object().unwrap() {
            assert_eq!(value, &known[field], "{}'s {field}", command.name);
        }
    }
}

#[test]
fn reads_messages_like_the_typescript_version() {
    let read = |text: &str| Arguments::new(Id::new(1), text, FLAGS);

    for known in RECORDED["messages"].as_array().unwrap() {
        let text = known["text"].as_str().unwrap();
        let mut arguments = read(text);
        let mut words = Vec::new();
        while let Some(word) = arguments.word() {
            words.push(word);
        }
        let mut arguments = read(text);
        let values: Vec<_> = words
            .iter()
            .map(|word| read_every_way(word, &read))
            .collect();
        let ours = json!({
            "text": text,
            "words": words,
            "silent": arguments.has(&["silent", "s"]),
            "reason": arguments.value(&["reason", "r"]),
            "reasons": arguments.values(&["reason", "r"]),
            "from": arguments.values(&["from"]),
            "rest": arguments.rest(),
            "values": values,
        });
        assert_eq!(&ours, known, "{text:?}");
    }
}

fn read_every_way(word: &str, read: &dyn Fn(&str) -> Arguments) -> Value {
    // JavaScript writes whole numbers without a point.
    let number = read(word).number().map(|number| {
        if number.fract() == 0.0 {
            json!(number as i64)
        } else {
            json!(number)
        }
    });
    json!({
        "string": read(word).word(),
        "number": number,
        "id": read(word).record_id(),
        "boolean": read(word).boolean(),
        "duration": read(word).duration(false),
        "relativeDuration": read(word).duration(true),
        "user": read(word).parsed(parse_user_id),
        "channel": read(word).parsed(parse_channel_id),
    })
}

fn event(kind: &str, data: &Value) -> Event {
    Event {
        kind: kind.into(),
        data: serde_json::value::to_raw_value(data).unwrap(),
        change: crate::lib::cache::Change::None,
    }
}

/// Handles one event, until everything it caused is done.
async fn handle(app: &std::sync::Arc<crate::app::App>, kind: &str, data: Value) {
    let (sender, arriving) = tokio::sync::mpsc::channel(1);
    sender.send(event(kind, &data)).await.unwrap();
    drop(sender);
    handle_all(app.clone(), arriving).await;
}

fn interaction(kind: u8, data: Value) -> Value {
    json!({
        "id": "1000000000000000002", "application_id": ME, "type": kind, "token": "abc",
        "guild_id": GUILD, "channel_id": CHANNEL, "data": data,
        "member": {
            "user": { "id": "400000000000000004", "username": "ada" }, "roles": [],
            "permissions": "0",
        },
    })
}

#[tokio::test]
async fn answers_typed_commands() {
    let (app, discord) = app("typed_commands").await;
    let rules = format!("GET applications/{ME}/guilds/{GUILD}/commands/permissions");
    discord.answer(&rules, 200, json!([]));
    let sent = format!("POST channels/{CHANNEL}/messages");

    // Neither is a command.
    handle(&app, "MESSAGE_CREATE", message("hello", &[])).await;
    handle(&app, "MESSAGE_CREATE", message("!nope", &[])).await;
    assert!(discord.asked().is_empty());

    handle(&app, "MESSAGE_CREATE", message("!ping", &[])).await;
    handle(
        &app,
        "MESSAGE_CREATE",
        message(&format!("<@{ME}> ping"), &[]),
    )
    .await;
    let asked = discord.asked();
    let asked: Vec<_> = asked.iter().map(|asked| asked.what.as_str()).collect();
    assert_eq!(asked, [&rules, &sent, &sent]);

    // Its default permission is Timeout Members.
    handle(&app, "MESSAGE_CREATE", message("!whois", &[])).await;
    let refused = discord.asked().pop().unwrap();
    assert!(refused.raw.contains("permission"), "{}", refused.raw);
    assert_eq!(
        refused.body["message_reference"]["message_id"],
        "1000000000000000001"
    );
    assert_eq!(refused.headers["authorization"], "Bot secret");

    handle(&app, "MESSAGE_CREATE", message("!whois", &[MODERATORS])).await;
    let shown = discord.asked().pop().unwrap();
    assert!(shown.raw.contains("400000000000000004"), "{}", shown.raw);

    handle(&app, "MESSAGE_CREATE", message("!help ping", &[])).await;
    let help = discord.asked().pop().unwrap();
    assert!(help.raw.contains("!ping"), "{}", help.raw);
}

#[tokio::test]
async fn answers_the_command_menu_and_components() {
    let (app, discord) = app("command_menu").await;
    let on = json!({ "commands": { "overrides": { "User Info": { "enabled": true } } } });
    super::save_settings(&app.database, &on).await;
    let callback = "POST interactions/1000000000000000002/abc/callback?with_response=false";
    let original = format!("PATCH webhooks/{ME}/abc/messages/@original");

    handle(
        &app,
        "INTERACTION_CREATE",
        interaction(2, json!({ "name": "ping" })),
    )
    .await;
    let asked = discord.asked();
    assert_eq!(asked[0].what, callback);
    assert_eq!(asked[0].body, json!({ "type": 5, "data": {} }));
    assert_eq!(asked[1].what, original);
    // The token in the address is all it needs.
    assert!(!asked[1].headers.contains_key("authorization"));

    // Menu commands are always private.
    let data = json!({ "name": "User Info", "target_id": "400000000000000004" });
    handle(&app, "INTERACTION_CREATE", interaction(2, data)).await;
    let asked = discord.asked();
    assert_eq!(asked[0].body, json!({ "type": 5, "data": { "flags": 64 } }));
    assert_eq!(asked.last().unwrap().what, original);

    handle(
        &app,
        "INTERACTION_CREATE",
        interaction(3, json!({ "custom_id": "x" })),
    )
    .await;
    let asked = discord.asked();
    let answer = &asked[0].body;
    assert_eq!(
        (&answer["type"], &answer["data"]["flags"]),
        (&json!(4), &json!(64))
    );
    let content = answer["data"]["content"].as_str().unwrap();
    assert!(content.contains("executing this component"), "{content}");
}

#[tokio::test]
async fn changes_the_slowmode() {
    let (app, discord) = app("slowmode").await;
    let channel = json!({
        "id": CHANNEL, "guild_id": GUILD, "type": 0, "name": "general",
        "rate_limit_per_user": 5,
        "permission_overwrites": [
            { "id": GUILD, "type": 0, "allow": (1 << 4).to_string(), "deny": "0" },
        ],
    });
    app.cache
        .apply("CHANNEL_UPDATE", &channel.to_string())
        .unwrap();
    let rules = format!("GET applications/{ME}/guilds/{GUILD}/commands/permissions");
    let everyone = json!({ "id": GUILD, "type": 1, "permission": true });
    discord.answer(
        &rules,
        200,
        json!([{ "id": ME, "permissions": [everyone] }]),
    );
    let edit = format!("PATCH channels/{CHANNEL}");
    discord.answer(&edit, 200, channel);

    handle(&app, "MESSAGE_CREATE", message("!sm +10s", &[])).await;
    let asked = discord.asked();
    let edited = asked.iter().find(|asked| asked.what == edit).unwrap();
    assert_eq!(edited.body, json!({ "rate_limit_per_user": 15 }));
    assert_eq!(
        edited.headers["x-audit-log-reason"],
        "Slowmode%20set%20by%20%40ada%20(400000000000000004)"
    );
    assert!(asked.last().unwrap().raw.contains("15 seconds"));

    handle(&app, "MESSAGE_CREATE", message("!sm 5s", &[])).await;
    assert!(!discord.asked().iter().any(|asked| asked.what == edit));
}

#[tokio::test]
async fn reports_what_discord_refused() {
    let (app, discord) = app("refused").await;
    let users = "GET users/400000000000000005";
    discord.answer(
        users,
        403,
        json!({ "code": 50013, "message": "Missing Permissions" }),
    );
    let rules = format!("GET applications/{ME}/guilds/{GUILD}/commands/permissions");
    discord.answer(&rules, 200, json!([]));

    handle(
        &app,
        "MESSAGE_CREATE",
        message("!av 400000000000000005", &[]),
    )
    .await;
    let told = discord.asked().pop().unwrap();
    let content = told.body["content"].as_str().unwrap();
    assert!(
        content.starts_with("Discord could not complete this action."),
        "{content}"
    );
}

#[tokio::test]
async fn registers_commands_once() {
    let (app, discord) = app("registration").await;
    let path = format!("applications/{ME}/guilds/{GUILD}/commands");
    let put = format!("PUT {path}");
    let limited = vec![
        ("retry-after", "0.2".to_owned()),
        ("x-ratelimit-bucket", "a".to_owned()),
    ];
    discord.answer_with(&put, (429, limited, json!({})));
    discord.answer(&put, 200, json!([{ "id": "31", "name": "ping" }]));
    let guild = GUILD.parse().unwrap();

    let registration = app.registration.clone();
    let running = tokio::spawn(async move { registration.run().await });
    app.registration.check(guild, false).await.unwrap();
    let mut asked = Vec::new();
    while asked.len() < 3 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        asked.extend(discord.asked());
    }
    let globals = format!("PUT applications/{ME}/commands");
    assert!(
        asked
            .iter()
            .any(|asked| asked.what == globals && asked.body == json!([]))
    );
    let registered = asked.iter().rfind(|asked| asked.what == put).unwrap();
    // It's off until a server turns it on.
    let registered = registered.body.as_array().unwrap();
    assert!(registered.iter().any(|command| command["name"] == "ping"));
    assert!(
        registered
            .iter()
            .all(|command| command["name"] != "User Info")
    );

    let mut id = None;
    for _ in 0..100 {
        id = app.registration.command_id(guild, "ping").await.unwrap();
        if id.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(id, Some(Id::new(31)));
    app.registration.check(guild, false).await.unwrap();
    running.abort();
}

/// A misspelled message only fails once someone runs the command, so this looks for them.
#[test]
fn sends_only_messages_that_exist() {
    let known = repaint_responses::definitions();
    let group = |key: &str| key.split('.').next().unwrap().to_owned();
    let groups: HashSet<_> = known.keys().map(|key| group(key)).collect();
    let mut folders = vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
    let mut found = 0;

    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.ends_with("tests") {
                continue;
            }
            if path.is_dir() {
                folders.push(path);
                continue;
            }
            for text in std::fs::read_to_string(&path).unwrap().split('"') {
                let is_key = text.split('.').count() == 2
                    && text
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase() || b"._".contains(&byte));
                if is_key && groups.contains(&group(text)) {
                    assert!(known.contains_key(text), "{} has {text}", path.display());
                    found += 1;
                }
            }
        }
    }
    assert!(found > 10);
}
