//! Commands from what members do to what's saved and answered.

use serde_json::{Value, json};

use crate::{
    discord::testing::Asked,
    infractions::{Infraction, Order},
    testing::{
        CHANNEL, GUILD, HOOK, ME, MODERATORS, Scene, TARGET, message, recent_id, scene, stored,
    },
};

const MENU: u8 = 2;
const BUTTON: u8 = 3;
const FORM: u8 = 5;
const MODERATOR: &str = "400000000000000004";

fn interaction(kind: u8, user_id: &str, data: Value) -> Value {
    json!({
        "id": "100000000000000002", "application_id": ME, "type": kind, "token": "abc",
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
        let (guild_id, target_id) = (GUILD.parse().unwrap(), TARGET.parse().unwrap());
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
    let button = buttons.find(|button| button["label"] == label);
    let button = button.unwrap_or_else(|| panic!("no {label} in {}", asked.raw));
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
    let evidence = scene.app.evidence_of(GUILD.parse().unwrap(), infraction.id);
    let evidence = evidence.await.unwrap();
    // Without transcripts, it links to the message.
    let link = format!("https://discord.com/channels/{GUILD}/{CHANNEL}/{id}");
    let kept: Vec<_> = evidence.iter().map(|item| &item.content).collect();
    assert_eq!(kept, [&link]);
}
