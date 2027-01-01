//! Commands from what members do to what's saved and answered.

use serde_json::{Value, json};

use super::{
    CHANNEL, GUILD, HOOK, ME, MODERATORS, Scene, TARGET, fakes::Asked, message, recent_id, scene,
    stored,
};
use crate::lib::infractions::{Infraction, Order};

const MENU: u8 = 2;
const BUTTON: u8 = 3;
const FORM: u8 = 5;
const MODERATOR: &str = "400000000000000004";

fn interaction(kind: u8, user_id: &str, data: Value) -> Value {
    json!({
        "id": recent_id(0), "application_id": ME, "type": kind, "token": "abc",
        "guild_id": GUILD, "channel_id": CHANNEL, "data": data,
        "member": {
            "user": { "id": user_id, "username": "ada" }, "roles": [MODERATORS],
            "permissions": "0",
        },
    })
}

impl Scene {
    async fn does(&self, kind: u8, data: Value) -> Vec<Asked> {
        let interaction = interaction(kind, MODERATOR, data);
        self.happens("INTERACTION_CREATE", interaction).await
    }

    async fn types(&self, text: &str) -> Vec<Asked> {
        self.happens("MESSAGE_CREATE", message(text, &[MODERATORS]))
            .await
    }

    async fn infractions(&self) -> Vec<Infraction> {
        let guild_id = GUILD.parse().unwrap();
        let target_id = TARGET.parse().unwrap();
        let order = Order::Oldest;
        let found = self.app.infractions_of(guild_id, target_id, order, None);
        found.await.unwrap()
    }

    async fn reasons(&self) -> Vec<String> {
        let infractions = self.infractions().await.into_iter();
        infractions
            .filter_map(|infraction| infraction.reason)
            .collect()
    }
}

/// Gets the last answer to an interaction.
fn answer(asked: &[Asked]) -> &Asked {
    let mut asked = asked.iter().rev();
    asked
        .find(|asked| asked.what.ends_with("/@original") || asked.what.contains("/callback"))
        .unwrap()
}

/// Gets the ID of a button, by its label.
fn button(asked: &Asked, label: &str) -> String {
    let rows = asked.body["components"].as_array().unwrap();
    let mut buttons = rows.iter().flat_map(|row| {
        let buttons = row["components"].as_array();
        buttons.into_iter().flatten()
    });
    let button = buttons
        .find(|button| button["label"] == label)
        .unwrap_or_else(|| panic!("no {label} in {}", asked.raw));

    button["custom_id"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn punishes_lists_changes_and_clears() {
    let scene = scene("infraction_commands").await;
    let user = json!({ "id": TARGET, "username": "grace" });
    scene
        .discord
        .answer(&format!("GET users/{TARGET}"), 200, user);
    let user = json!({ "id": MODERATOR, "username": "ada" });
    scene
        .discord
        .answer(&format!("GET users/{MODERATOR}"), 200, user);

    let asked = scene
        .types(&format!("!masswarn\n<@{TARGET}> Red\nblue"))
        .await;
    assert!(asked.last().unwrap().raw.contains('2'));
    assert!(scene.infractions().await.is_empty());

    let expected: Vec<_> = (1..=10).map(|number| format!("Paint {number}")).collect();
    let lines = expected
        .iter()
        .map(|reason| format!("\n<@{TARGET}> {reason}"));
    scene
        .types(&format!("!masswarn{}", lines.collect::<String>()))
        .await;
    assert_eq!(scene.reasons().await, expected);

    // The list goes on to its next page, for whoever asked for it.
    let options = json!([{ "name": "user", "type": 6, "value": TARGET }]);
    let users = json!({ "users": { TARGET: { "id": TARGET, "username": "grace" } } });
    let list = json!({ "name": "list-infractions", "options": options, "resolved": users });
    let asked = scene.does(MENU, list).await;
    let first = answer(&asked);
    assert!(first.raw.contains("Paint 10") && !first.raw.contains("Paint 1 "));

    let next = json!({ "custom_id": button(first, "→") });
    let other = interaction(BUTTON, "400000000000000005", next.clone());
    let asked = scene.happens("INTERACTION_CREATE", other).await;
    assert!(answer(&asked).raw.contains("Only the member who opened"));
    let asked = scene.does(BUTTON, next).await;
    let second = answer(&asked);
    assert!(!second.raw.contains("Paint 10"), "{}", second.raw);
    assert!(button(second, "←").contains(":p:"));

    let asked = scene.types("!update-infraction-reason 3 Green").await;
    assert!(asked.iter().any(|asked| asked.what.contains(HOOK)));
    let asked = scene.types("!inspect-infraction #3").await;
    assert!(asked.last().unwrap().raw.contains("Green"));
    scene.types("!update-infraction-expiration 7d").await;

    assert!(scene.infractions().await[9].expires_at.is_some());
    scene.types("!evidence 3 https://a.example/x").await;
    let evidence = scene.app.evidence_of(GUILD.parse().unwrap(), 3).await;
    assert_eq!(evidence.unwrap()[0].content, "https://a.example/x");

    // Nothing is cleared until it's confirmed, and pressing twice does nothing more.
    let options = json!([
        { "name": "target", "type": 6, "value": TARGET },
        { "name": "count", "type": 4, "value": 9 },
        { "name": "order", "type": 3, "value": "oldest" },
    ]);
    let clear = json!({ "name": "clear-infractions", "options": options, "resolved": users });
    let asked = scene.does(MENU, clear).await;
    let confirm = json!({ "custom_id": button(answer(&asked), "Confirm") });
    assert_eq!(scene.reasons().await.len(), 10);

    let asked = scene.does(BUTTON, confirm.clone()).await;
    assert!(!answer(&asked).raw.contains("Confirm"));
    let log = asked
        .iter()
        .find(|asked| asked.what.contains(HOOK))
        .unwrap();
    assert!(log.raw.contains("cleared-infractions-") && log.raw.contains("Green"));
    assert_eq!(scene.reasons().await, ["Paint 10"]);
    scene.does(BUTTON, confirm).await;
    assert_eq!(scene.reasons().await.len(), 1);

    let options = json!([{ "name": "id", "type": 4, "value": 10 }]);
    let delete = json!({ "name": "delete-infraction", "options": options });
    scene.does(MENU, delete).await;
    assert!(scene.infractions().await.is_empty());
}

#[tokio::test]
async fn punishes_a_messages_author() {
    let scene = scene("punish_form").await;
    let id = recent_id(1_000);
    scene.relay.store(stored(&id, TARGET, "spam"));

    let author = json!({ "id": TARGET, "username": "grace" });
    let sent = json!({ "id": id, "channel_id": CHANNEL, "content": "spam", "author": author });
    let menu = json!({
        "name": "Punish Author", "target_id": id, "resolved": { "messages": { &id: sent } },
    });
    let asked = scene.does(MENU, menu).await;
    let form = &answer(&asked).body;
    assert_eq!(form["type"], 9);
    let form_id = &form["data"]["custom_id"];
    assert_eq!(form_id, &json!(format!("punish:{TARGET}:{id}:purge")));

    let field = |id: &str, value: &str| json!({ "type": 18, "component": { "type": 4, "custom_id": id, "value": value } });
    let action = json!({ "type": 3, "custom_id": "action", "values": ["Mute"] });
    let filled = json!({
        "custom_id": form_id,
        "components": [
            { "type": 18, "component": action },
            field("expiration", "2h"), field("reason", " Spamming "), field("purge", "1"),
        ],
    });

    scene.does(FORM, filled).await;
    let infraction = &scene.infractions().await[0];
    assert_eq!(infraction.reason.as_deref(), Some("Spamming"));
    assert!(infraction.expires_at.is_some());
    assert!(scene.relay.get(&id).unwrap().deleted);
    let evidence = scene
        .app
        .evidence_of(GUILD.parse().unwrap(), infraction.id)
        .await
        .unwrap();

    // Without transcripts, it links to the message.
    let link = format!("https://discord.com/channels/{GUILD}/{CHANNEL}/{id}");
    let kept: Vec<_> = evidence.iter().map(|item| &item.content).collect();
    assert_eq!(kept, [&link]);
}

/// What an interaction's options say about the member that tests act on.
fn users() -> Value {
    let user = json!({ "id": TARGET, "username": "grace" });
    json!({ "users": { TARGET: user }, "members": { TARGET: { "roles": [] } } })
}

#[tokio::test]
async fn keeps_notes_and_changes_nicknames() {
    let scene = scene("notes").await;
    let user = json!({ "id": TARGET, "username": "grace" });
    let get = format!("GET users/{TARGET}");
    scene.discord.answer(&get, 200, user);
    let user = json!({ "id": MODERATOR, "username": "ada" });
    let get = format!("GET users/{MODERATOR}");
    scene.discord.answer(&get, 200, user);

    let menu = json!({ "name": "Add Note", "target_id": TARGET, "resolved": users() });
    let asked = scene.does(MENU, menu).await;
    let form = &answer(&asked).body["data"];
    assert_eq!(form["title"], "Note on grace", "{:?}", answer(&asked).raw);
    let filled = json!({
        "custom_id": form["custom_id"],
        "components": [{ "type": 18, "component": {
            "type": 4, "custom_id": "content", "value": " Note 1 ",
        } }],
    });

    let asked = scene.does(FORM, filled).await;
    assert!(answer(&asked).raw.contains("Added note `#1`"));

    for number in 2..=6 {
        scene
            .types(&format!("!note add {TARGET} Note {number}"))
            .await;
    }

    let options = json!([{ "name": "list", "type": 1, "options": [
        { "name": "user", "type": 6, "value": TARGET },
    ] }]);
    let list = json!({ "name": "note", "options": options, "resolved": users() });
    let asked = scene.does(MENU, list).await;
    let first = answer(&asked);
    assert!(first.raw.contains("Note 6") && !first.raw.contains("Note 1"));

    let next = json!({ "custom_id": button(first, "→") });
    let asked = scene.does(BUTTON, next).await;
    assert!(answer(&asked).raw.contains("Note 1"));

    let last = |asked: &[Asked]| asked.last().unwrap().raw.clone();
    let edited = scene.types("!note edit 1 Changed").await;
    let removed = scene.types("!note remove #1").await;
    assert_ne!(last(&edited), last(&removed));
    let missing = scene.types("!note remove 1").await;
    assert_ne!(last(&removed), last(&missing));
    assert!(scene.types("!note paint").await.is_empty());

    let edit = format!("PATCH guilds/{GUILD}/members/{TARGET}");
    let member =
        json!({ "user": { "id": TARGET, "username": "grace" }, "roles": [], "nick": "Red" });
    scene.discord.answer(&edit, 200, member);
    let asked = scene.types(&format!("!nickname set {TARGET} Red")).await;
    let change = asked.iter().find(|asked| asked.what == edit);

    // Moderators in this server can't, until their role is let.
    assert!(change.is_none());
    let role = json!({ "guild_id": GUILD, "role": {
        "id": MODERATORS, "name": "Role", "position": 1, "permissions": (1_u64 << 27).to_string(),
    } });
    scene.happens("GUILD_ROLE_UPDATE", role).await;
    let asked = scene.types(&format!("!nickname set {TARGET} Red")).await;
    let change = asked.iter().find(|asked| asked.what == edit).unwrap();
    assert_eq!(change.body, json!({ "nick": "Red" }));

    let asked = scene.types(&format!("!nickname clear {TARGET}")).await;
    let change = asked.iter().find(|asked| asked.what == edit).unwrap();
    assert_eq!(change.body, json!({ "nick": null }));
}

#[tokio::test]
async fn purges_and_searches() {
    let scene = scene("purges").await;
    let ids: Vec<_> = (0..5).map(|age| recent_id(60_000 - age * 1_000)).collect();
    for (id, author) in ids.iter().zip([TARGET, MODERATOR, TARGET, TARGET, TARGET]) {
        scene.relay.store(stored(id, author, "wet paint"));
    }

    let is_deleted = |id: &str| scene.relay.get(id).unwrap().deleted;

    let search = json!({ "name": "search-messages", "resolved": users(), "options": [
        { "name": "count", "type": 4, "value": 500 },
        { "name": "user", "type": 6, "value": TARGET },
        { "name": "after", "type": 3, "value": ids[0] },
    ] });
    let asked = scene.does(MENU, search).await;
    let found = &answer(&asked).raw;
    assert!(
        found.contains(&format!("#general ({CHANNEL}) - 3 messages")),
        "{found}"
    );
    assert!(found.contains("@grace - wet paint"));

    // A purge of many waits until it's confirmed.
    let purge = |count: u16| {
        json!({ "name": "purge", "resolved": users(), "options": [
        { "name": "count", "type": 4, "value": count },
        { "name": "user", "type": 6, "value": TARGET },
    ] })
    };

    let asked = scene.does(MENU, purge(101)).await;
    let cancel = json!({ "custom_id": button(answer(&asked), "Cancel") });
    scene.does(BUTTON, cancel.clone()).await;

    let asked = scene.does(BUTTON, cancel).await;
    assert!(asked.iter().all(|asked| !asked.what.contains("@original")));
    assert!(ids.iter().all(|id| !is_deleted(id)));
    scene.does(MENU, purge(1)).await;
    assert!(is_deleted(&ids[4]) && !is_deleted(&ids[3]));

    // From a message on, only what its author sent goes.
    let author = json!({ "id": TARGET, "username": "grace" });
    let sent = json!({ "id": ids[2], "channel_id": CHANNEL, "content": "", "author": author });
    let menu = json!({
        "name": "Purge User From Here", "target_id": ids[2],
        "resolved": { "messages": { &ids[2]: sent } },
    });
    let asked = scene.does(MENU, menu).await;
    let confirm = json!({ "custom_id": button(answer(&asked), "Delete") });
    let asked = scene.does(BUTTON, confirm).await;
    let is_bulk = |asked: &Asked| asked.what.ends_with("/messages/bulk-delete");
    assert_eq!(asked.iter().filter(|asked| is_bulk(asked)).count(), 1);

    let left: Vec<_> = ids.iter().map(|id| is_deleted(id)).collect();
    assert_eq!(left, [false, false, true, true, true]);

    let asked = scene.types("!purge 5 --user nobody").await;
    assert!(asked.iter().all(|asked| !is_bulk(asked)));
}

/// Gets what was sent to or changed in the review channel.
fn cards(asked: &[Asked]) -> Vec<&Asked> {
    let cards = asked.iter().filter(|asked| asked.what.contains(HOOK));
    cards.collect()
}

/// Lets the server find its members and the message that a review is on.
fn know_people(scene: &Scene) {
    for (id, name) in [(TARGET, "grace"), (MODERATOR, "ada")] {
        let user = json!({ "id": id, "username": name });
        scene.discord.answer(&format!("GET users/{id}"), 200, user);
    }
}

#[tokio::test]
async fn asks_for_bans_and_decides_about_them() {
    let scene = scene("ban_requests").await;
    know_people(&scene);

    let menu = json!({ "name": "Request Ban", "target_id": TARGET, "resolved": users() });
    let asked = scene.does(MENU, menu).await;
    let form = &answer(&asked).body["data"]["custom_id"];
    assert_eq!(*form, json!(format!("ban-request-submit:{TARGET}")));

    let field = |id: &str, value: &str| json!({ "type": 18, "component": { "type": 4, "custom_id": id, "value": value } });
    let fields = json!([field("duration", "7d"), field("reason", "Red paint")]);
    let form = json!({ "custom_id": form, "components": fields });
    let asked = scene.does(FORM, form.clone()).await;
    let card = cards(&asked)[0];
    assert!(card.what.starts_with("POST") && card.raw.contains("Red paint"));
    assert!(
        !answer(&asked).raw.contains("Reference"),
        "{}",
        answer(&asked).raw
    );

    // Asking twice changes nothing.
    let asked = scene.does(FORM, form.clone()).await;
    assert!(cards(&asked).is_empty());

    let press =
        |action: &str, id: u8| json!({ "custom_id": format!("ta:ban_request.{action}:{id}") });
    let mut stranger = interaction(BUTTON, TARGET, press("accept", 1));
    stranger["member"]["roles"] = json!([]);
    scene.happens("INTERACTION_CREATE", stranger).await;
    assert!(scene.infractions().await.is_empty());

    let asked = scene.does(BUTTON, press("accept", 1)).await;
    let ban = format!("PUT guilds/{GUILD}/bans/{TARGET}");
    assert!(
        asked.iter().any(|asked| asked.what == ban),
        "{}",
        answer(&asked).raw
    );
    assert!(
        cards(&asked)
            .iter()
            .any(|card| card.what.starts_with("PATCH"))
    );

    let infractions = scene.infractions().await;
    assert_eq!(infractions[0].reason.as_deref(), Some("Red paint"));
    assert!(infractions[0].expires_at.is_some());
    let asked = scene.does(BUTTON, press("accept", 1)).await;
    assert!(!asked.iter().any(|asked| asked.what == ban));

    // A ban that fails leaves the request open.
    scene.types(&format!("!request ban <@{TARGET}> Blue")).await;
    let refused = json!({ "code": 50013, "message": "Missing Permissions" });
    scene.discord.answer_instead(&ban, 403, refused);
    scene.does(BUTTON, press("accept", 2)).await;
    assert_eq!(scene.infractions().await.len(), 1);

    // Someone else's ban closes it.
    let user = json!({ "id": TARGET, "username": "grace" });
    let banned = json!({ "guild_id": GUILD, "user": user });
    let asked = scene.happens("GUILD_BAN_ADD", banned).await;
    assert!(
        cards(&asked)
            .iter()
            .any(|card| card.what.starts_with("PATCH"))
    );
    let asked = scene.does(BUTTON, press("deny", 2)).await;
    assert!(cards(&asked).is_empty());

    // Clearing covers what's open then.
    scene
        .types(&format!("!request ban <@{TARGET}> Green"))
        .await;
    let clear = json!({ "name": "clear-ban-requests" });
    let asked = scene.does(MENU, clear).await;
    let confirm = json!({ "custom_id": button(answer(&asked), "Confirm") });
    let asked = scene.does(BUTTON, confirm).await;
    assert!(answer(&asked).raw.contains('1'), "{}", answer(&asked).raw);
    assert!(!cards(&asked).is_empty());
}

#[tokio::test]
async fn takes_reports_and_follows_what_happens_to_them() {
    let scene = scene("reports").await;
    know_people(&scene);
    let report = |id: &str| {
        let message = json!({
            "id": id, "channel_id": CHANNEL, "type": 0, "content": format!("Hello <@{TARGET}>"),
            "author": { "id": TARGET, "username": "grace" },
        });
        let resolved = json!({ "messages": { id: message } });
        json!({ "name": "Report Message", "target_id": id, "resolved": resolved })
    };

    let send = |id: &str| {
        let reason = json!({ "type": 4, "custom_id": "reason", "value": "Rude" });
        let fields = json!([{ "type": 18, "component": reason }]);
        json!({ "custom_id": format!("message-report-submit:{id}"), "components": fields })
    };

    let first = recent_id(60_000);
    let asked = scene.does(MENU, report(&first)).await;
    assert!(answer(&asked).raw.contains("Report Message"));
    let asked = scene.does(FORM, send(&first)).await;
    let shown = cards(&asked)[0].raw.clone();
    assert!(
        shown.contains("Rude") && shown.contains("@grace"),
        "{shown}"
    );

    // Another reporter joins the same report.
    let other = "400000000000000005";
    for (kind, data) in [(MENU, report(&first)), (FORM, send(&first))] {
        let sent = interaction(kind, other, data);
        let asked = scene.happens("INTERACTION_CREATE", sent).await;
        if kind == FORM {
            let card = cards(&asked)[0];
            assert!(card.what.starts_with("PATCH") && card.raw.contains(other));
        }
    }

    let asked = scene.does(MENU, report(&first)).await;
    assert!(!answer(&asked).raw.contains("custom_id\":\"reason"));

    // An edit shows on the card.
    let edited = json!({
        "id": first, "guild_id": GUILD, "channel_id": CHANNEL, "content": "Sorry",
        "author": { "id": TARGET, "username": "grace" }, "type": 0,
        "edited_timestamp": "2099-01-01T00:00:00+00:00",
    });
    let asked = scene.happens("MESSAGE_UPDATE", edited).await;
    assert!(
        asked
            .iter()
            .any(|asked| asked.what.starts_with("PATCH") && asked.raw.contains("Sorry"))
    );

    // The audit log says who deleted it.
    let entry = json!({
        "id": recent_id(0), "guild_id": GUILD, "action_type": 72, "user_id": MODERATOR,
        "target_id": TARGET, "options": { "channel_id": CHANNEL, "count": "1" },
    });
    scene.happens("GUILD_AUDIT_LOG_ENTRY_CREATE", entry).await;
    let deleted = json!({ "id": first, "guild_id": GUILD, "channel_id": CHANNEL });
    let asked = scene.happens("MESSAGE_DELETE", deleted).await;
    let by = format!("<@{MODERATOR}>");
    assert!(
        asked
            .iter()
            .any(|asked| asked.what.starts_with("PATCH") && asked.raw.contains(&by))
    );

    let press = |action: &str, id: u8| json!({ "custom_id": format!("ta:report.{action}:{id}") });
    let asked = scene.does(BUTTON, press("resolve", 1)).await;
    assert!(
        cards(&asked)
            .iter()
            .any(|card| card.what.starts_with("PATCH"))
    );
    let asked = scene.does(BUTTON, press("resolve", 1)).await;
    assert!(cards(&asked).is_empty());

    // A reviewer deletes another, and punishes whoever wrote it.
    let second = recent_id(30_000);
    scene.does(MENU, report(&second)).await;
    scene.does(FORM, send(&second)).await;
    let asked = scene.does(BUTTON, press("delete_message", 2)).await;
    let delete = format!("DELETE channels/{CHANNEL}/messages/{second}");
    assert!(
        asked.iter().any(|asked| asked.what == delete),
        "{}",
        answer(&asked).raw
    );

    let asked = scene.does(BUTTON, press("warn", 2)).await;
    let form = answer(&asked).body["data"]["custom_id"].clone();
    let reason = json!({ "type": 4, "custom_id": "reason", "value": "Be nice" });
    let fields = json!([{ "type": 18, "component": reason }]);
    let form = json!({ "custom_id": form, "components": fields });
    let asked = scene.does(FORM, form).await;
    assert_eq!(scene.reasons().await, ["Be nice"]);
    assert!(
        asked
            .iter()
            .any(|asked| asked.raw.contains("ta:report.resolve:2"))
    );

    let asked = scene.types("!reports search").await;
    assert!(asked.last().unwrap().raw.contains("**#2**"));
    let asked = scene.types("!reports leaderboard accuracy").await;
    let raw = &asked.last().unwrap().raw;
    assert!(raw.contains("**100%** accurate (1 reports)"), "{raw}");
    assert!(raw.contains("**50%** accurate (2 reports)"), "{raw}");

    // Blocking someone is saved in the settings.
    let asked = scene
        .types(&format!("!reports blacklist <@{TARGET}> 7d"))
        .await;
    assert!(asked.last().unwrap().raw.contains(TARGET));
    let settings = scene
        .app
        .settings
        .guild(GUILD.parse().unwrap())
        .await
        .unwrap();

    let blocks = &settings.data.message_reports.blacklisted_users;
    assert!(blocks[0].user_id == TARGET && blocks[0].until.is_some());
    scene
        .types(&format!("!reports unblacklist <@{TARGET}>"))
        .await;
    let settings = scene
        .app
        .settings
        .guild(GUILD.parse().unwrap())
        .await
        .unwrap();

    assert!(settings.data.message_reports.blacklisted_users.is_empty());

    // A ban closes what's left.
    let user = json!({ "id": TARGET, "username": "grace" });
    let banned = json!({ "guild_id": GUILD, "user": user });
    let asked = scene.happens("GUILD_BAN_ADD", banned).await;
    assert!(
        cards(&asked)
            .iter()
            .any(|card| card.what.starts_with("PATCH"))
    );
    let asked = scene.types("!reports search").await;
    assert!(!asked.last().unwrap().raw.contains("**#2**"));
}

#[tokio::test]
async fn mutes_and_purges_with_a_reaction() {
    let scene = scene("quick_actions").await;
    know_people(&scene);
    let says = async |text: &str| scene.types(text).await.pop().unwrap().raw;

    let add = "!quick mutes add 🔇 1h Too loud --purge_amount";
    assert!(says(&format!("{add} 11")).await.contains("10"));
    assert!(says(&format!("{add} 2")).await.contains("1 hour"));
    says("!quick purges add 🧹 5").await;
    assert!(says("!quick mutes list").await.contains("purge 2"));

    let ids = [recent_id(3_000), recent_id(2_000), recent_id(1_000)];
    for id in &ids {
        scene.relay.store(stored(id, TARGET, "LA LA LA"));
    }

    let react = |emoji: &str, by: &str| {
        json!({
            "guild_id": GUILD, "channel_id": CHANNEL, "message_id": ids[0], "user_id": by,
            "message_author_id": TARGET, "emoji": { "id": null, "name": emoji },
            "member": { "user": { "id": by, "username": "ada" }, "roles": [MODERATORS] },
        })
    };

    // Only whoever set it up can use it.
    let other = react("🔇", "400000000000000005");
    assert!(
        scene
            .happens("MESSAGE_REACTION_ADD", other)
            .await
            .is_empty()
    );

    let asked = scene
        .happens("MESSAGE_REACTION_ADD", react("🔇", MODERATOR))
        .await;
    let mute = format!("PATCH guilds/{GUILD}/members/{TARGET}");
    assert!(asked.iter().any(|asked| asked.what == mute));
    let purge = format!("POST channels/{CHANNEL}/messages/bulk-delete");
    let purged = asked.iter().find(|asked| asked.what == purge).unwrap();
    assert_eq!(purged.body["messages"], json!([ids[0], ids[2]]));

    let result = cards(&asked);
    assert!(
        result
            .iter()
            .any(|log| log.raw.contains("@ada") && log.raw.contains("LA LA LA"))
    );
    let infractions = scene.infractions().await;
    assert_eq!(infractions[0].reason.as_deref(), Some("Too loud"));

    let asked = scene
        .happens("MESSAGE_REACTION_ADD", react("🧹", MODERATOR))
        .await;
    assert!(
        asked.iter().any(|asked| asked.what.contains(&ids[1])),
        "{asked:?}"
    );
    says("!quick purges remove 🧹").await;
    let again = react("🧹", MODERATOR);
    assert!(
        scene
            .happens("MESSAGE_REACTION_ADD", again)
            .await
            .is_empty()
    );
}

#[tokio::test]
async fn tells_members_about_what_they_follow() {
    let scene = scene("highlights").await;
    know_people(&scene);
    let says = async |text: &str| scene.types(text).await.pop().unwrap().raw;
    assert!(says("!highlights list").await.contains("no highlights"));
    assert!(says("!highlights pattern add (").await.contains("("));

    says("!highlights pattern add pa.nt").await;
    says(&format!("!highlights channel add <#{CHANNEL}> include")).await;
    let listed = says("!highlights list").await;
    assert!(
        listed.contains("`pa.nt`") && listed.contains(CHANNEL),
        "{listed}"
    );

    let sent = |content: &str| {
        let mut sent = message(content, &[]);
        sent["id"] = json!(recent_id(0));
        sent["author"] = json!({ "id": TARGET, "username": "grace" });
        sent
    };

    let asked = scene.happens("MESSAGE_CREATE", sent("Wet PAINT")).await;
    let told = asked.last().unwrap();
    assert!(
        told.raw.contains("Wet PAINT") && told.raw.contains("grace"),
        "{asked:?}"
    );

    // They were just told about this author.
    assert!(
        scene
            .happens("MESSAGE_CREATE", sent("paint"))
            .await
            .is_empty()
    );
    says(&format!("!highlights user add {TARGET}")).await;
    says("!highlights clear").await;
    assert!(says("!highlights list").await.contains("no highlights"));
}
