//! A server where everything is logged, to send events to.

use std::{sync::Arc, time::Duration};

use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{CHANNEL, FakeRelay, GUILD, ME, MODERATORS, app_with_messages, save_settings};
use crate::{
    app::App,
    discord::testing::{Asked, FakeDiscord},
    events::handle_all,
    gateway::Event,
};

pub const HOOK: &str = "webhooks/500000000000000001/hook";
/// A member with no roles.
pub const TARGET: &str = "400000000000000002";

pub struct Scene {
    pub app: Arc<App>,
    pub discord: FakeDiscord,
    pub relay: FakeRelay,
}

/// A server that logs everything, where Repaint may do anything.
pub async fn scene(name: &str) -> Scene {
    let (app, discord, relay) = app_with_messages(name).await;
    let webhook = json!({
        "id": "500000000000000001", "channel_id": CHANNEL,
        "url": format!("https://discord.com/api/{HOOK}"),
    });
    let log = |events: Value| json!({ "webhooks": [webhook], "events": events });
    let every = json!(["Create", "Update", "Delete"]);
    let on = json!({ "enabled": true });
    let reviewed = json!({
        "enabled": true, "webhook": webhook, "reviewer_roles": [MODERATORS],
    });
    let settings = json!({
        "ban_requests": reviewed,
        "message_reports": reviewed,
        "commands": { "overrides": {
            "Add Note": on, "Purge From Here": on, "Purge User From Here": on,
            "Report Message": on, "Request Ban": on,
        } },
        "highlights": { "enabled": true },
        "infractions": { "enforce_reason_on": [] },
        "quick_actions": {
            "mutes": { "enabled": true, "allowed_roles": [MODERATORS], "purge_limit": 10 },
            "purges": { "enabled": true, "allowed_roles": [MODERATORS] },
        },
        "logging": {
            "infractions": { "webhooks": [webhook] },
            "quick_mute_results": { "webhooks": [webhook] },
            "quick_purge_results": { "webhooks": [webhook] },
            "messages": log(json!(["Delete", "Update", "BulkDelete"])),
            "members": log(json!(["Join", "Leave", "Update"])),
            "roles": log(every.clone()),
            "channels": log(every),
        },
    });
    save_settings(&app.database, &settings).await;
    // Everyone may view the channel and read its messages, and moderators delete them, kick
    // and ban.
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
            role(MODERATORS, 1, 1 << 40 | 1 << 13 | 1 << 1 | 1 << 2),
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
    pub async fn happens(&self, kind: &str, data: Value) -> Vec<Asked> {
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
    pub async fn logs(&self, kind: &str, data: Value) -> String {
        let asked = self.happens(kind, data).await;
        let mut logs = asked.into_iter().filter(|asked| asked.what.contains(HOOK));
        let log = logs
            .next()
            .unwrap_or_else(|| panic!("{kind} wasn't logged"));
        assert!(logs.next().is_none());
        log.raw
    }
}
