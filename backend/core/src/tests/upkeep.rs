//! What keeps Repaint itself going: cleanups, registering commands after a save, and the commands
//! for its developers.

use std::{sync::Arc, time::Duration};

use diesel::{QueryDsl, dsl::count_star};
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use repaint_database::{
    Notice,
    tables::{audit_entry, bot_error},
};
use repaint_service::protocol::messages::{
    OP_CLEANUP, OP_DELETE_EXPIRED, OP_SET_FULL, OP_TAKE_ACTIVE_GUILDS, OP_USAGE,
};
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::sleep};

use super::{
    CHANNEL, DEVELOPER, GUILD, ME, app_with_messages, change_settings, message, recent_id, scene,
};
use crate::lib::{
    audit_log, error_log, messages,
    settings::{GUILD_CHANGED, Settings},
};

/// A server on the higher plan, and one that may keep entries of both logs longer.
const PAID: &str = "100000000000000002";
const RAISED: &str = "100000000000000003";

const PLANS: &str = r#"
    INSERT INTO "TierGrant" (id, guild_id, tier, source, granted_by, revoked_at) VALUES
        (1, '100000000000000002', 1, 'Manual', '5', NULL),
        (1, '100000000000000001', 1, 'Manual', '5', now());
    INSERT INTO "LimitOverride" (guild_id, key, value, source, created_by) VALUES
        ('100000000000000003', 'audit_log_retention_days', 100, 'Developer', '5'),
        ('100000000000000003', 'error_log_retention_days', 100, 'Developer', '5'),
        ('100000000000000003', 'message_age_days', 9, 'Developer', '5');
"#;

#[tokio::test]
async fn deletes_what_each_plan_no_longer_keeps() {
    let (app, _, relay) = app_with_messages("old_entries").await;

    let mut connection = app.database.get().await.unwrap();
    connection.batch_execute(PLANS).await.unwrap();

    // The plans keep the audit log for 30 and 60 days, and the error log for 14 and 30.
    for (number, guild_id) in [GUILD, PAID, RAISED].iter().enumerate() {
        for days in [1, 20, 40, 70] {
            let insert = format!(
                r#"INSERT INTO "AuditEntry" (id, guild_id, at, kind, action, actor_type)
                    VALUES ({days}, '{guild_id}', now() - interval '{days} days', 'Punishment',
                        'warn', 'Moderator');
                INSERT INTO "BotError" (id, guild_id, title, description, solution, operation,
                        code, occurrences, first_seen_at, last_seen_at)
                    VALUES ('{number}-{days}', '{guild_id}', '', '', '', '', '', 1, now(),
                        now() - interval '{days} days');"#
            );

            connection.batch_execute(&insert).await.unwrap();
        }
    }

    audit_log::clean_up(&app).await.unwrap();
    error_log::clean_up(&app).await.unwrap();

    let left: Vec<(String, i64)> = audit_entry::table
        .group_by(audit_entry::guild_id)
        .select((audit_entry::guild_id, count_star()))
        .order_by(audit_entry::guild_id)
        .load(&mut connection)
        .await
        .unwrap();

    let kept = |counts: [i64; 3]| {
        let ids = [GUILD, PAID, RAISED].map(str::to_owned);
        ids.into_iter().zip(counts).collect::<Vec<_>>()
    };
    assert_eq!(left, kept([2, 3, 4]));
    let left: Vec<(String, i64)> = bot_error::table
        .group_by(bot_error::guild_id)
        .select((bot_error::guild_id, count_star()))
        .order_by(bot_error::guild_id)
        .load(&mut connection)
        .await
        .unwrap();

    assert_eq!(left, kept([1, 2, 4]));

    // Messages are kept for 7 and 14 days, but the tests' Repaint keeps none for longer than 7.
    relay
        .storage
        .lock()
        .unwrap()
        .insert(OP_DELETE_EXPIRED, vec![json!(3)]);
    messages::delete_expired(&app).await.unwrap();
    let (_, asked) = relay.asked.lock().unwrap().remove(0);
    assert_eq!(asked[0], json!([0]));

    let mut others: Vec<_> = asked[1][0][1].as_array().unwrap().clone();
    others.sort_by_key(Value::to_string);
    assert_eq!(others, [json!(PAID), json!(RAISED)]);
    assert_eq!(asked[1][1][1], json!([]));
}

#[tokio::test]
async fn cleans_up_messages_and_tells_when_storage_is_full() {
    let (app, _, relay) = app_with_messages("message_storage").await;
    change_settings(&app, |data| {
        let rule = &mut data["storage"]["cleanup"]["messages"];
        rule["enabled"] = true.into();
        rule["trigger_percent"] = 80.into();
        rule["target_percent"] = 50.into();
    })
    .await;
    let quota = 1_i64 << 30;
    let now = jiff::Timestamp::now().as_millisecond();
    let usage = |bytes: i64| {
        json!({ GUILD: {
            "bytes": bytes, "oldestCreatedAt": null, "cleanupCutoff": now - 1_000,
            "fullSince": null, "fullUntil": null,
        } })
    };

    let cleaned = json!({
        "deletedCount": 2, "freedBytes": 1, "remainingBytes": quota, "isTargetReached": false,
    });
    relay.storage.lock().unwrap().extend([
        (OP_TAKE_ACTIVE_GUILDS, vec![json!([GUILD])]),
        (OP_USAGE, vec![usage(quota + 1), usage(quota)]),
        (OP_CLEANUP, vec![cleaned]),
        (OP_SET_FULL, vec![json!(null)]),
    ]);

    messages::check_storage(&app).await.unwrap();

    let asked = relay.asked.lock().unwrap().clone();
    let opcodes: Vec<_> = asked.iter().map(|(opcode, _)| *opcode).collect();
    assert_eq!(
        opcodes,
        [
            OP_TAKE_ACTIVE_GUILDS,
            OP_USAGE,
            OP_CLEANUP,
            OP_USAGE,
            OP_SET_FULL
        ]
    );
    assert_eq!(asked[2].1[1], json!(quota / 2));
    assert_eq!(asked[4].1[1], json!(true));

    assert!(app.errors.flush().await);

    let mut connection = app.database.get().await.unwrap();
    let mut codes: Vec<String> = bot_error::table
        .select(bot_error::code)
        .load(&mut connection)
        .await
        .unwrap();
    codes.sort();
    assert_eq!(codes, ["storage_cleanup_recent", "storage_full"]);
}

#[tokio::test]
async fn registers_commands_after_a_save() {
    let scene = scene("saved_commands").await;
    let app = &scene.app;
    let (loaded, followed) = mpsc::unbounded_channel();
    let settings = Arc::new(Settings::new(
        app.database.clone(),
        Arc::clone(&app.cache),
        Arc::clone(&app.errors),
        mpsc::unbounded_channel().0,
        loaded,
    ));

    let registration = crate::lib::handling::Registration::new(
        Arc::clone(&app.cache),
        app.database.clone(),
        Arc::clone(&app.discord),
        Arc::clone(&settings),
    );

    let put = format!("PUT applications/{ME}/guilds/{GUILD}/commands");
    scene.discord.answer(&put, 200, json!([]));
    let running = tokio::spawn(async move {
        tokio::join!(registration.run(), registration.follow(followed));
    });

    settings.handle(Notice::Received {
        channel: GUILD_CHANGED.to_owned(),
        payload: GUILD.to_owned(),
    });
    let mut registered = None;
    for _ in 0..100 {
        sleep(Duration::from_millis(50)).await;
        let mut asked = scene.discord.asked().into_iter();
        registered = asked.rfind(|asked| asked.what == put);
        if registered.is_some() {
            break;
        }
    }

    running.abort();
    let names = registered.unwrap().body;
    let mut names = names.as_array().unwrap().iter();
    assert!(names.any(|command| command["name"] == "Add Note"));
}

/// A message from one of Repaint's developers, who isn't a moderator.
fn typed(text: &str) -> Value {
    let mut message = message(text, &[]);
    message["id"] = recent_id(0).into();
    message["author"]["id"] = DEVELOPER.into();
    message
}

#[tokio::test]
async fn describes_the_process_only_to_developers() {
    let scene = scene("process").await;
    let asked = scene
        .happens("MESSAGE_CREATE", message("!stats", &[]))
        .await;
    assert!(asked.iter().all(|asked| !asked.what.starts_with("POST")));

    let asked = scene.happens("MESSAGE_CREATE", typed("!STATS")).await;
    let sent = asked.last().unwrap();
    assert_eq!(sent.what, format!("POST channels/{CHANNEL}/messages"));
    assert_eq!(sent.body["flags"], json!(1 << 15));

    let parts = &sent.body["components"][0]["components"];
    assert_eq!(parts[0]["content"], "### Statistics");
    let cache = parts[4]["content"].as_str().unwrap();
    assert!(
        cache.starts_with("**Cache**\n1 server • 1 channel • 3 roles"),
        "{cache}"
    );
}

#[tokio::test]
async fn rebuilds_a_server_only_for_its_owner() {
    let scene = scene("template").await;
    let guild = format!("GET guilds/{GUILD}");
    scene
        .discord
        .answer(&guild, 200, json!({ "id": GUILD, "owner_id": "5" }));
    let asked = scene.happens("MESSAGE_CREATE", typed("!template")).await;
    let refusal = asked.last().unwrap().raw.clone();
    assert!(refusal.contains("Only this server's owner"), "{refusal}");

    let owned = json!({ "id": GUILD, "owner_id": DEVELOPER });
    scene.discord.answer_instead(&guild, 200, owned);
    let asked = scene.happens("MESSAGE_CREATE", typed("!template")).await;
    let buttons = &asked.last().unwrap().body["components"][0]["components"];
    let press = |user_id: &str| {
        json!({
            "id": recent_id(0), "application_id": ME, "type": 3, "token": "abc",
            "guild_id": GUILD, "channel_id": CHANNEL,
            "data": { "custom_id": buttons[0]["custom_id"] },
            "member": {
                "user": { "id": user_id, "username": "ada" }, "roles": [], "permissions": "0",
            },
        })
    };

    let top = "200000000000000009";
    let managed = "200000000000000008";
    let low = "200000000000000007";
    let role = |id: &str, position: u8, managed: bool| {
        json!({
            "id": id, "name": format!("Role {position}"), "position": position,
            "permissions": "8", "managed": managed,
        })
    };

    let roles = json!([
        role(GUILD, 0, false),
        role(low, 1, false),
        role(managed, 2, true),
        role(top, 5, false),
        role("200000000000000006", 6, false),
    ]);

    let discord = &scene.discord;
    discord.answer(&format!("GET guilds/{GUILD}/roles"), 200, roles);
    let channels = json!([{ "id": CHANNEL, "type": 0, "name": "general" }]);
    discord.answer(&format!("GET guilds/{GUILD}/channels"), 200, channels);

    let myself = json!({ "user": { "id": ME, "username": "Repaint" }, "roles": [top] });
    discord.answer(&format!("GET guilds/{GUILD}/members/{ME}"), 200, myself);
    let made = json!({
        "id": "210000000000000001", "name": "New", "position": 1, "permissions": "0",
    });
    discord.answer(&format!("POST guilds/{GUILD}/roles"), 200, made);

    // Each has an ID of its own, since settings can't name one channel twice.
    for index in 1..=99 {
        let id = format!("3100000000000000{index:02}");
        let made = json!({ "id": id, "type": 0, "name": "new", "guild_id": GUILD });
        discord.answer(&format!("POST guilds/{GUILD}/channels"), 200, made);
        let made = json!({ "id": format!("5100000000000000{index:02}"), "token": "secret" });
        discord.answer(&format!("POST channels/{id}/webhooks"), 200, made);
    }

    let asked = scene.happens("INTERACTION_CREATE", press("5")).await;
    assert!(
        asked
            .iter()
            .any(|asked| asked.raw.contains("Only the developer"))
    );
    assert!(asked.iter().all(|asked| !asked.what.starts_with("DELETE")));

    let asked = scene.happens("INTERACTION_CREATE", press(DEVELOPER)).await;
    let deleted: Vec<_> = asked
        .iter()
        .filter(|asked| asked.what.starts_with("DELETE"))
        .map(|asked| asked.what.as_str())
        .collect();
    let role = format!("DELETE guilds/{GUILD}/roles/{low}");
    assert_eq!(deleted, [format!("DELETE channels/{CHANNEL}"), role]);
    let count = |what: String| asked.iter().filter(|asked| asked.what == what).count();
    assert_eq!(count(format!("POST guilds/{GUILD}/roles")), 12);
    assert_eq!(count(format!("POST guilds/{GUILD}/channels")), 58);

    let done = asked.last().unwrap();
    let is_told = done.what.starts_with("POST channels/3100") && done.what.ends_with("/messages");
    assert!(is_told, "{}", done.what);
    assert!(done.raw.contains("Kept @Role 6") && done.raw.contains("Kept @Role 5"));

    let settings = scene
        .app
        .settings
        .guild(GUILD.parse().unwrap())
        .await
        .unwrap();

    let webhook = settings.data.ban_requests.webhook.as_ref().unwrap();
    let hook = webhook.channel_id.replacen('3', "5", 1);
    let url = format!("https://discord.com/api/webhooks/{hook}/secret");
    assert_eq!(webhook.url, url);

    // Pressing again does nothing.
    let asked = scene.happens("INTERACTION_CREATE", press(DEVELOPER)).await;
    assert!(
        asked
            .last()
            .unwrap()
            .raw
            .contains("This confirmation expired.")
    );
    assert!(asked.iter().all(|asked| !asked.what.starts_with("DELETE")));
}
