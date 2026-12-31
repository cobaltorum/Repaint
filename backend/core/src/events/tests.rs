use std::{sync::Arc, time::Duration};

use repaint_database::tables::InfractionFlag;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::handle_all;
use crate::{
    app::App,
    discord::testing::{Asked, FakeDiscord},
    gateway::Event,
    infractions::Order,
    testing::{
        CHANNEL, FakeRelay, GUILD, ME, MODERATORS, app_with_messages, message, recent_id,
        save_settings, stored,
    },
};

const HOOK: &str = "webhooks/500000000000000001/hook";
const TARGET: &str = "400000000000000002";

struct Scene {
    app: Arc<App>,
    discord: FakeDiscord,
    relay: FakeRelay,
}

/// A server that logs everything, where Repaint may do anything.
async fn scene(name: &str) -> Scene {
    let (app, discord, relay) = app_with_messages(name).await;
    let webhook = json!({
        "id": "500000000000000001", "channel_id": CHANNEL,
        "url": format!("https://discord.com/api/{HOOK}"),
    });
    let log = |events: Value| json!({ "webhooks": [webhook], "events": events });
    let every = json!(["Create", "Update", "Delete"]);
    let settings = json!({
        "infractions": { "enforce_reason_on": [] },
        "logging": {
            "infractions": { "webhooks": [webhook] },
            "messages": log(json!(["Delete", "Update", "BulkDelete"])),
            "members": log(json!(["Join", "Leave", "Update"])),
            "roles": log(every.clone()),
            "channels": log(every),
        },
    });
    save_settings(&app.database, &settings).await;
    // Everyone may view the channel and read its messages, and moderators delete them.
    let role = |id: &str, position: u8, permissions: u64| {
        json!({
            "id": id, "name": "Role", "position": position,
            "permissions": permissions.to_string(),
        })
    };
    let bots = "200000000000000009";
    let guild = json!({
        "id": GUILD, "name": "Paints", "owner_id": "5",
        "roles": [
            role(GUILD, 0, 1 << 10 | 1 << 11 | 1 << 14 | 1 << 16 | 1 << 31),
            role(MODERATORS, 1, 1 << 40 | 1 << 13),
            role(bots, 5, 8),
        ],
        "channels": [{ "id": CHANNEL, "type": 0, "name": "general" }],
        "members": [
            { "user": { "id": ME, "username": "Repaint" }, "roles": [bots] },
            { "user": { "id": TARGET, "username": "grace" }, "roles": [] },
        ],
    });
    app.cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
    let rules = format!("GET applications/{ME}/guilds/{GUILD}/commands/permissions");
    discord.answer(&rules, 200, json!([]));
    Scene {
        app,
        discord,
        relay,
    }
}

impl Scene {
    /// Handles an event the way it arrives, and gets what Discord was asked because of it.
    async fn happens(&self, kind: &str, data: Value) -> Vec<Asked> {
        let change = self.app.cache.apply(kind, &data.to_string()).unwrap();
        let (sender, arriving) = mpsc::channel(1);
        let data = serde_json::value::to_raw_value(&data).unwrap();
        let event = Event {
            kind: kind.into(),
            data,
            change,
        };
        sender.send(event).await.unwrap();
        drop(sender);
        handle_all(Arc::clone(&self.app), arriving).await;
        self.app.tasks.close();
        let done = self.app.tasks.wait();
        tokio::time::timeout(Duration::from_secs(20), done)
            .await
            .unwrap();
        self.app.tasks.reopen();
        self.discord.asked()
    }

    /// Handles an event that's logged, and gets the log.
    async fn logs(&self, kind: &str, data: Value) -> String {
        let asked = self.happens(kind, data).await;
        let mut logs = asked.into_iter().filter(|asked| asked.what.contains(HOOK));
        let log = logs
            .next()
            .unwrap_or_else(|| panic!("{kind} wasn't logged"));
        assert!(logs.next().is_none());
        log.raw
    }
}

#[tokio::test]
async fn logs_deleted_and_edited_messages() {
    let scene = scene("message_logs").await;
    let (first, second) = (recent_id(2_000), recent_id(1_000));
    scene.relay.store(stored(&first, TARGET, "red paint"));
    let mut reply = stored(&second, TARGET, "blue paint");
    reply.reference_id = Some(first.clone());
    scene.relay.store(reply);

    let mut edited = message("green paint", &[]);
    edited["id"] = json!(second);
    edited["author"] = json!({ "id": TARGET, "username": "grace" });
    let log = scene.logs("MESSAGE_UPDATE", edited.clone()).await;
    for text in ["blue paint", "green paint", "red paint"] {
        assert!(log.contains(text), "{log}");
    }
    let content = scene.relay.get(&second).unwrap().content;
    assert_eq!(content.as_deref(), Some("green paint"));
    // Discord also says so when it only adds an embed.
    assert!(scene.happens("MESSAGE_UPDATE", edited).await.is_empty());

    let place = |id: &str| json!({ "id": id, "channel_id": CHANNEL, "guild_id": GUILD });
    let log = scene.logs("MESSAGE_DELETE", place(&second)).await;
    assert!(log.contains("green paint"), "{log}");
    assert!(scene.relay.get(&second).unwrap().deleted);
    let log = scene.logs("MESSAGE_DELETE", place(&recent_id(0))).await;
    assert!(log.contains("wasn't cached."), "{log}");

    let ids = [first.clone(), recent_id(500)];
    let bulk = json!({ "ids": ids, "channel_id": CHANNEL, "guild_id": GUILD });
    let log = scene.logs("MESSAGE_DELETE_BULK", bulk).await;
    assert!(log.contains('2'), "{log}");
    assert!(scene.relay.get(&first).unwrap().deleted);
}

#[tokio::test]
async fn logs_what_changes_in_a_server() {
    let scene = scene("server_logs").await;
    let mut channel = json!({
        "id": "300000000000000005", "guild_id": GUILD, "type": 0, "name": "paint",
    });
    let log = scene.logs("CHANNEL_CREATE", channel.clone()).await;
    assert!(log.contains("**Slowmode (seconds):** 0"), "{log}");
    assert!(
        scene
            .happens("CHANNEL_UPDATE", channel.clone())
            .await
            .is_empty()
    );
    channel["topic"] = json!("Oil only");
    let log = scene.logs("CHANNEL_UPDATE", channel.clone()).await;
    assert!(log.contains("**Topic:** None → Oil only"), "{log}");
    // Repaint can't see it anymore, and Discord makes up the rest.
    channel["flags"] = json!(1 << 17);
    channel["name"] = json!("___hidden___");
    assert!(
        scene
            .happens("CHANNEL_UPDATE", channel.clone())
            .await
            .is_empty()
    );
    let log = scene.logs("CHANNEL_DELETE", channel).await;
    assert!(log.contains("a channel Repaint can't see"), "{log}");
    assert!(!log.contains("___hidden___"), "{log}");

    let mut thread = json!({
        "id": "300000000000000006", "guild_id": GUILD, "type": 11, "name": "brushes",
        "parent_id": CHANNEL,
    });
    // Repaint was only added to it.
    let joined = scene.happens("THREAD_CREATE", thread.clone()).await;
    assert!(joined.is_empty());
    thread["newly_created"] = json!(true);
    scene.logs("THREAD_CREATE", thread).await;

    let role = json!({
        "guild_id": GUILD,
        "role": { "id": "200000000000000005", "name": "Artists", "position": 1, "permissions": "2" },
    });
    let log = scene.logs("GUILD_ROLE_CREATE", role).await;
    assert!(log.contains("KickMembers"), "{log}");
    let role = json!({ "guild_id": GUILD, "role_id": "200000000000000005" });
    let log = scene.logs("GUILD_ROLE_DELETE", role).await;
    assert!(log.contains("Artists"), "{log}");

    let mut member = json!({
        "guild_id": GUILD, "roles": [], "joined_at": "2024-01-01T00:00:00+00:00",
        "user": { "id": "400000000000000008", "username": "joan" },
    });
    let log = scene.logs("GUILD_MEMBER_ADD", member.clone()).await;
    assert!(log.contains("400000000000000008"), "{log}");
    member["nick"] = json!("Miró");
    let log = scene.logs("GUILD_MEMBER_UPDATE", member.clone()).await;
    assert!(log.contains("**Nickname:** None → Miró"), "{log}");
    let log = scene.logs("GUILD_MEMBER_REMOVE", member).await;
    assert!(log.contains("400000000000000008"), "{log}");
}

#[tokio::test]
async fn records_punishments_from_the_audit_log() {
    let scene = scene("native_punishments").await;
    let mut entry = json!({
        "id": recent_id(0), "guild_id": GUILD, "action_type": 24, "target_id": TARGET,
        "user_id": "400000000000000004", "reason": "Too loud.",
        "changes": [{
            "key": "communication_disabled_until",
            "new_value": "2099-01-01T00:00:00+00:00",
        }],
    });
    let moderator = json!({ "id": "400000000000000004", "username": "ada" });
    scene
        .discord
        .answer("GET users/400000000000000004", 200, moderator);
    let log = scene
        .logs("GUILD_AUDIT_LOG_ENTRY_CREATE", entry.clone())
        .await;
    assert!(log.contains("Too loud."), "{log}");
    // The same entry can arrive again after a reconnect.
    let again = scene
        .happens("GUILD_AUDIT_LOG_ENTRY_CREATE", entry.clone())
        .await;
    assert!(again.is_empty());
    // Repaint's own are recorded when they're given.
    entry["id"] = json!(recent_id(-1));
    entry["user_id"] = json!(ME);
    let own = scene.happens("GUILD_AUDIT_LOG_ENTRY_CREATE", entry).await;
    assert!(own.is_empty());

    let (guild_id, target_id) = (GUILD.parse().unwrap(), TARGET.parse().unwrap());
    let saved = scene
        .app
        .infractions_of(guild_id, target_id, Order::Oldest, None)
        .await
        .unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].flag, Some(InfractionFlag::Native));
    assert!(saved[0].expires_at.is_some());
}

#[tokio::test]
async fn purges_with_a_typed_punishment() {
    let scene = scene("typed_punishments").await;
    let ids = [recent_id(3_000), recent_id(2_000), recent_id(1_000)];
    for id in &ids {
        scene.relay.store(stored(id, TARGET, "spam"));
    }
    let typed = |text: &str| message(text, &[MODERATORS]);

    let asked = scene.happens("MESSAGE_CREATE", typed("!warn")).await;
    let reply = &asked.last().unwrap().raw;
    assert!(reply.contains("warn"), "{reply}");
    let command = format!("!warn <@{TARGET}> --purge 101 Spamming");
    scene.happens("MESSAGE_CREATE", typed(&command)).await;
    assert!(ids.iter().all(|id| !scene.relay.get(id).unwrap().deleted));

    let command = format!("!warn <@{TARGET}> Spamming --purge 2");
    let asked = scene.happens("MESSAGE_CREATE", typed(&command)).await;
    let bulk = format!("POST channels/{CHANNEL}/messages/bulk-delete");
    let deleted = asked.iter().find(|asked| asked.what == bulk).unwrap();
    assert_eq!(deleted.body, json!({ "messages": [ids[2], ids[1]] }));
    let left = ids
        .iter()
        .filter(|id| !scene.relay.get(id).unwrap().deleted);
    assert_eq!(left.collect::<Vec<_>>(), [&ids[0]]);

    // Its event has nothing left to log.
    let event = json!({ "ids": ids[1..], "channel_id": CHANNEL, "guild_id": GUILD });
    assert!(scene.happens("MESSAGE_DELETE_BULK", event).await.is_empty());

    let (guild_id, target_id) = (GUILD.parse().unwrap(), TARGET.parse().unwrap());
    let infractions = scene
        .app
        .infractions_of(guild_id, target_id, Order::Oldest, None);
    let infractions = infractions.await.unwrap();
    assert_eq!(infractions.len(), 1);
    assert_eq!(infractions[0].reason.as_deref(), Some("Spamming"));
}
