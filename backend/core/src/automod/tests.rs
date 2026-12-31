use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::RunQueryDsl;
use repaint_database::tables::infraction;
use serde_json::{Value, json};

use crate::{
    discord::testing::Asked,
    testing::{
        CHANNEL, GUILD, HOOK, MODERATORS, Scene, TARGET, change_settings, message, recent_id, scene,
    },
};

fn text(content: &str) -> Value {
    json!({ "content": content })
}

/// Turns on rules against paint.
async fn set_rules(scene: &Scene) {
    change_settings(&scene.app, |data| {
        data["dictionaries"] = json!([
            { "id": "paint", "name": "Paint", "type": "Words", "entries": ["paint"] },
            { "id": "bots", "name": "Bots", "type": "Patterns", "entries": ["^spam\\d+$"] },
        ]);
        let trigger = json!({ "type": "Words", "word_dictionaries": ["paint"] });
        data["automod"] = json!({
            "enabled": true,
            "dehoist_names": true,
            "messages": [
                { "id": "told", "template": text("Hi ${target_username}: ${automod_matches}") },
                { "id": "alert", "template": text("${automod_name}${message_content}") },
            ],
            "rules": [{
                "id": "paint", "name": "No paint", "triggers": [trigger],
                "actions": [
                    { "type": "Delete" },
                    { "type": "CreateMessage", "message_id": "told" },
                    { "type": "Alert", "message_id": "alert" },
                    { "type": "CreateInfractions", "warn": { "reason": "Painting" } },
                ],
            }],
            "native_rules": [{
                "rule_id": "700000000000000001", "name": "Discord's", "execution_action": 1,
                "actions": [{ "type": "Alert", "message_id": "alert" }],
            }],
            "name_rules": [{
                "id": "names", "name": "Names", "triggers": [trigger],
                "actions": [{ "type": "Rename" }, { "type": "Alert", "message_id": "alert" }],
            }],
        });
        data["join_protection"] = json!({
            "screen_joins": true, "screening_action": "Kick",
            "blocked_username_pattern_dictionaries": ["bots"],
        });
        for log in ["automod", "name_filter", "join_protection"] {
            data["logging"][log]["webhooks"] = json!([{
                "id": "500000000000000001", "channel_id": CHANNEL,
                "url": format!("https://discord.com/api/{HOOK}"),
            }]);
        }
        data["logging"]["members"]["webhooks"] = json!([]);
        data["logging"]["infractions"]["webhooks"] = json!([]);
    })
    .await;
}

fn raws<'a>(asked: &'a [Asked], what: &str) -> Vec<&'a str> {
    let asked = asked.iter().filter(|asked| asked.what.contains(what));
    asked.map(|asked| asked.raw.as_str()).collect()
}

#[tokio::test]
async fn acts_on_messages() {
    let scene = scene("automod_messages").await;
    set_rules(&scene).await;
    let by_target = |content: &str| {
        let mut message = message(content, &[]);
        message["id"] = json!(recent_id(0));
        message["author"] = json!({ "id": TARGET, "username": "grace" });
        message
    };
    let sent = scene.happens("MESSAGE_CREATE", by_target("hello")).await;
    assert!(sent.is_empty(), "{sent:?}");

    let asked = scene
        .happens("MESSAGE_CREATE", by_target("wet PAINT"))
        .await;
    assert_eq!(raws(&asked, "DELETE channels/").len(), 1);
    let posted = raws(&asked, &format!("POST channels/{CHANNEL}/messages"));
    assert!(posted[0].contains("Hi grace: Words: paint"), "{posted:?}");
    assert!(raws(&asked, HOOK)[0].contains("wet PAINT"));
    let mut connection = scene.app.database.get().await.unwrap();
    let reasons: Vec<Option<String>> = infraction::table
        .filter(infraction::target_id.eq(TARGET))
        .select(infraction::reason)
        .load(&mut connection)
        .await
        .unwrap();
    assert_eq!(reasons, [Some("Painting".to_owned())]);

    // Forwards count as what they show, and edits are checked again.
    let mut forward = by_target("");
    forward["message_snapshots"] = json!([{ "message": { "content": "paint" } }]);
    let asked = scene.happens("MESSAGE_CREATE", forward).await;
    assert_eq!(raws(&asked, "DELETE channels/").len(), 1);
    let mut edited = by_target("paint");
    assert!(
        raws(
            &scene.happens("MESSAGE_UPDATE", edited.clone()).await,
            "DELETE"
        )
        .is_empty()
    );
    edited["edited_timestamp"] = json!("2026-01-01T00:00:00+00:00");
    let asked = scene.happens("MESSAGE_UPDATE", edited).await;
    assert_eq!(raws(&asked, "DELETE channels/").len(), 1);
}

#[tokio::test]
async fn follows_up_on_discords_own_rules() {
    let scene = scene("automod_native").await;
    set_rules(&scene).await;
    let blocked = |kind: u8| {
        json!({
            "guild_id": GUILD, "rule_id": "700000000000000001", "rule_trigger_type": 1,
            "user_id": TARGET, "channel_id": CHANNEL, "content": "wet paint",
            "matched_keyword": "paint", "matched_content": "paint", "action": { "type": kind },
        })
    };
    let kind = "AUTO_MODERATION_ACTION_EXECUTION";
    assert!(scene.happens(kind, blocked(2)).await.is_empty());
    let asked = scene.happens(kind, blocked(1)).await;
    assert!(raws(&asked, HOOK)[0].contains("wet paint"), "{asked:?}");
    // It's too soon for another.
    assert!(scene.happens(kind, blocked(1)).await.is_empty());
}

#[tokio::test]
async fn checks_new_members_and_names() {
    let scene = scene("automod_names").await;
    set_rules(&scene).await;
    let member = |id: &str, name: &str| {
        json!({
            "guild_id": GUILD, "roles": [], "nick": null,
            "user": { "id": id, "username": name },
        })
    };
    let (first, second) = ("400000000000000021", "400000000000000022");
    let asked = scene
        .happens("GUILD_MEMBER_ADD", member(first, "spam12"))
        .await;
    let kick = format!("DELETE guilds/{GUILD}/members/{first}");
    assert_eq!(raws(&asked, &kick).len(), 1, "{asked:?}");
    assert!(
        raws(&asked, HOOK)[0].contains("blocked pattern"),
        "{asked:?}"
    );

    let place = format!("PATCH guilds/{GUILD}/members/{second}");
    let named = |nick: &str| {
        let mut member = member(second, "ada");
        member["nick"] = json!(nick);
        scene.discord.answer(&place, 200, member);
    };
    named("User A1B2C3D4");
    let asked = scene
        .happens("GUILD_MEMBER_ADD", member(second, "painter"))
        .await;
    assert!(raws(&asked, &place)[0].contains("User "), "{asked:?}");
    assert!(raws(&asked, HOOK).iter().any(|log| log.contains("painter")));

    let mut hoisted = member(second, "ada");
    hoisted["nick"] = json!("!! ada");
    named("ada");
    let asked = scene.happens("GUILD_MEMBER_UPDATE", hoisted.clone()).await;
    assert!(
        raws(&asked, &place)[0].contains("\"nick\":\"ada\""),
        "{asked:?}"
    );
    // Changing their roles doesn't change their name.
    hoisted["nick"] = json!("ada");
    scene.happens("GUILD_MEMBER_UPDATE", hoisted.clone()).await;
    hoisted["roles"] = json!([MODERATORS]);
    assert!(
        scene
            .happens("GUILD_MEMBER_UPDATE", hoisted)
            .await
            .is_empty()
    );
}
