//! Punishments from what a moderator asks to what Discord, the member and the logs get.

use std::{sync::Arc, time::Duration};

use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::RunQueryDsl;
use jiff::{Timestamp, ToSpan};
use repaint_database::tables::{
    EvidenceKind, InfractionAction, audit_entry, infraction_removal_job,
};
use serde_json::{Value, json};

use super::{
    CHANNEL, GUILD, ME, MODERATORS, app,
    fakes::{Asked, FakeDiscord},
    save_settings,
};
use crate::{
    app::App,
    lib::{
        cache::Member,
        infractions::{punish::Outcome, *},
        settings::GuildSettings,
    },
};

const MODERATOR: &str = "400000000000000001";
const TARGET: &str = "400000000000000002";
const HOOK: &str = "webhooks/500000000000000001/hook";

struct Scene {
    app: Arc<App>,
    discord: FakeDiscord,
    settings: Arc<GuildSettings>,
}

/// A server with a moderator, a member, and an infraction log.
async fn scene(name: &str, mut infractions: Value) -> Scene {
    let (app, discord) = app(name).await;
    let role = |id: &str, position: u8, permissions: u64| {
        json!({
            "id": id, "name": "Role", "position": position,
            "permissions": permissions.to_string(),
        })
    };

    let member = |id: &str, name: &str, roles: &[&str]| json!({ "user": { "id": id, "username": name }, "roles": roles });
    let bots = "200000000000000009";
    let guild = json!({
        "id": GUILD, "name": "Paints", "owner_id": "5",
        "roles": [role(GUILD, 0, 0), role(MODERATORS, 1, 0), role(bots, 5, 8)],
        "channels": [{ "id": CHANNEL, "type": 0, "name": "general" }],
        "members": [
            member(ME, "Repaint", &[bots]),
            member(MODERATOR, "grace", &[MODERATORS]),
            member(TARGET, "ada", &[]),
        ],
    });

    app.cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();

    infractions["enforce_reason_on"] = json!([]);
    let webhook = json!({
        "id": "500000000000000001", "channel_id": CHANNEL,
        "url": format!("https://discord.com/api/{HOOK}"),
    });
    let settings = json!({
        "infractions": infractions,
        "logging": { "infractions": { "webhooks": [webhook] } },
    });
    save_settings(&app.database, &settings).await;
    discord.answer(
        "POST users/@me/channels",
        200,
        json!({ "id": "600000000000000001", "type": 1 }),
    );
    let settings = app.settings.guild(GUILD.parse().unwrap()).await.unwrap();

    Scene {
        app,
        discord,
        settings,
    }
}

impl Scene {
    fn member(&self, id: &str) -> Arc<Member> {
        let id = id.parse().unwrap();
        self.app.cache.member(self.settings.id, id).unwrap()
    }

    fn asks(&self, action: InfractionAction) -> Punishment {
        let target = Person::Member(self.member(TARGET));
        Punishment::new(action, target, self.member(MODERATOR))
    }

    async fn punish(&self, data: Punishment) -> Outcome {
        self.app.punish(&self.settings, data).await.unwrap()
    }

    /// Waits for what follows, and gets everything Discord was asked.
    async fn asked(&self) -> Vec<Asked> {
        self.app.tasks.close();
        let done = self.app.tasks.wait();
        tokio::time::timeout(Duration::from_secs(20), done)
            .await
            .unwrap();
        self.app.tasks.reopen();
        self.discord.asked()
    }

    async fn infractions(&self) -> Vec<Infraction> {
        let target = TARGET.parse().unwrap();
        self.app
            .infractions_of(self.settings.id, target, Order::Oldest, None)
            .await
            .unwrap()
    }
}

fn position(asked: &[Asked], what: &str) -> usize {
    let found = asked.iter().position(|asked| asked.what.starts_with(what));
    let all: Vec<_> = asked.iter().map(|asked| &asked.what).collect();
    found.unwrap_or_else(|| panic!("no {what} in {all:?}"))
}

fn member_path() -> String {
    format!("guilds/{GUILD}/members/{TARGET}")
}

#[tokio::test]
async fn mutes_tells_and_logs() {
    let scene = scene("mutes", json!({})).await;
    let outcome = scene
        .punish(Punishment {
            reason: Some("Too loud.".to_owned()),
            expiration: Some("2h".to_owned()),
            evidence: vec![NewEvidence {
                kind: EvidenceKind::Text,
                content: "It was loud.".to_owned(),
            }],
            ..scene.asks(InfractionAction::Mute)
        })
        .await;

    assert_eq!(outcome.refusal, None);
    let infraction = outcome.infraction.unwrap();
    assert_eq!(infraction.id, 1);

    let asked = scene.asked().await;
    let edit = &asked[position(&asked, &format!("PATCH {}", member_path()))];
    let until: Timestamp = edit.body["communication_disabled_until"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(Some(until), infraction.expires_at);
    assert!(edit.headers.contains_key("x-audit-log-reason"));

    let told = position(&asked, "POST channels/600000000000000001/messages");
    let logged = position(&asked, &format!("POST {HOOK}"));
    assert!(told < logged);
    assert!(asked[told].raw.contains("Too loud."));
    assert!(asked[logged].raw.contains("It was loud."));

    let saved = scene.infractions().await;
    let url = format!("https://discord.com/channels/{GUILD}/{CHANNEL}/");
    let logged = saved[0].log_message_url.as_deref();
    assert!(logged.is_some_and(|logged| logged.starts_with(&url)));

    scene.app.audit.flush().await;

    let mut connection = scene.app.database.get().await.unwrap();
    let events: i64 = audit_entry::table
        .count()
        .get_result(&mut connection)
        .await
        .unwrap();
    assert_eq!(events, 1);
}

#[tokio::test]
async fn bans_for_a_while() {
    let scene = scene("bans", json!({})).await;
    let outcome = scene
        .punish(Punishment {
            expiration: Some("1d".to_owned()),
            ..scene.asks(InfractionAction::Ban)
        })
        .await;

    assert_eq!(outcome.refusal, None);
    let asked = scene.asked().await;
    let ban = format!("guilds/{GUILD}/bans/{TARGET}");

    // Once they're banned, they can't be messaged.
    let told = position(&asked, "POST channels/600000000000000001/messages");
    assert!(told < position(&asked, &format!("PUT {ban}")));

    // Nothing is due yet.
    end_punishments(&scene.app).await.unwrap();
    assert!(scene.asked().await.is_empty());

    let mut connection = scene.app.database.get().await.unwrap();
    diesel::update(infraction_removal_job::table)
        .set(infraction_removal_job::expires_at.eq(Timestamp::now() - 1.minute()))
        .execute(&mut connection)
        .await
        .unwrap();
    let user = json!({ "id": TARGET, "username": "ada" });
    scene
        .discord
        .answer(&format!("GET users/{TARGET}"), 200, user);
    end_punishments(&scene.app).await.unwrap();

    let asked = scene.asked().await;
    position(&asked, &format!("DELETE {ban}"));
    position(&asked, &format!("POST {HOOK}"));
    let saved = scene.infractions().await;
    assert_eq!(saved[1].action, InfractionAction::Unban);
    assert_eq!(saved[1].executor_id.to_string(), ME);
}

#[tokio::test]
async fn forgets_a_ban_that_failed() {
    let scene = scene("failed_bans", json!({})).await;
    let ban = format!("PUT guilds/{GUILD}/bans/{TARGET}");
    let refused = json!({ "code": 50013, "message": "Missing Permissions" });
    scene.discord.answer(&ban, 403, refused);
    let outcome = scene
        .punish(Punishment {
            expiration: Some("1d".to_owned()),
            ..scene.asks(InfractionAction::Ban)
        })
        .await;

    assert_eq!(outcome.refusal.as_deref(), Some("ban.failed"));
    assert!(outcome.infraction.is_none());
    assert!(scene.infractions().await.is_empty());

    let mut connection = scene.app.database.get().await.unwrap();
    let jobs: i64 = infraction_removal_job::table
        .count()
        .get_result(&mut connection)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
}

#[tokio::test]
async fn refuses_what_is_not_allowed() {
    let immune = json!({ "immune_roles": { "kick": [GUILD] } });
    let scene = scene("refusals", immune).await;
    let refusal = async |data| scene.punish(data).await.refusal.unwrap_or_default();
    let asks = |action| scene.asks(action);

    let myself = Person::Member(scene.member(MODERATOR));
    let mut data = asks(InfractionAction::Warn);
    data.target = myself;
    assert_eq!(refusal(data).await, "warn.self");

    let mut data = asks(InfractionAction::Mute);
    data.target = Person::Member(scene.member(ME));
    assert_eq!(refusal(data).await, "mute.bot");

    let mut data = asks(InfractionAction::Warn);
    data.executor = scene.member(TARGET);
    data.target = Person::Member(scene.member(MODERATOR));
    assert_eq!(refusal(data).await, "warn.hierarchy");

    assert_eq!(
        refusal(asks(InfractionAction::Mute)).await,
        "mute.expiration_required"
    );
    let mut data = asks(InfractionAction::Mute);
    data.expiration = Some("29d".to_owned());
    assert_eq!(refusal(data).await, "mute.invalid_expiration");

    let mut data = asks(InfractionAction::Warn);
    data.reason = Some("a".repeat(1_025));
    assert_eq!(refusal(data).await, "warn.reason_too_long");
    assert_eq!(
        refusal(asks(InfractionAction::Unmute)).await,
        "unmute.not_muted"
    );
    assert_eq!(
        refusal(asks(InfractionAction::Unban)).await,
        "unban.not_banned"
    );
    assert!(scene.infractions().await.is_empty());
}

#[tokio::test]
async fn punishes_at_a_threshold_once() {
    let threshold = json!({
        "id": "two", "action": "Warn", "count": 2,
        "actions": [
            {
                "type": "CreateInfractions",
                "mute": { "reason": "Two warnings.", "duration": "1h" },
            },
            { "type": "DirectMessage", "template": { "content": "${threshold_count} warnings" } },
        ],
    });

    let scene = scene("thresholds", json!({ "thresholds": [threshold] })).await;
    for _ in 0..3 {
        let outcome = scene.punish(scene.asks(InfractionAction::Warn)).await;
        assert_eq!(outcome.refusal, None);
        // The next one has to see what this one led to.
        let asked = scene.asked().await;
        let is_reached = scene.infractions().await.len() == 3;
        if is_reached {
            assert!(asked.iter().any(|asked| asked.raw.contains("2 warnings")));
        }
    }

    let saved = scene.infractions().await;
    let actions: Vec<_> = saved.iter().map(|saved| saved.action.name()).collect();
    assert_eq!(actions, ["Warn", "Warn", "Mute", "Warn"]);
    let mute = &saved[2];
    assert_eq!(mute.threshold_key.as_deref(), Some("two"));
    let basis = mute.threshold_basis.as_ref().unwrap();
    assert_eq!(basis["counted"], json!([2, 1]));
}
