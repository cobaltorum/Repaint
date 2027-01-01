//! What tests share: a database of their own, a stand-in for Discord, and everything on top. The
//! database runs in a container that removes itself, so these need Docker.

mod apis;
mod automod;
mod cache;
mod commands;
mod custom_commands;
mod detection;
mod events;
pub mod fakes;
mod gateway;
mod handling;
mod infractions;
mod locks;
mod logging;
mod reference;
mod settings;
mod upkeep;

use std::{sync::Arc, time::Duration};

use diesel::ExpressionMethods;
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use redis::aio::{ConnectionManager, ConnectionManagerConfig};
use repaint_config::Settings as _;
use repaint_database::{Database, tables::config};
use repaint_service::{protocol::messages::StoredMessage, testing::postgres_server};
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::sleep};
use tokio_util::task::TaskTracker;

use crate::{
    app::App,
    events::handle_all,
    lib::{
        audit_log::AuditLog,
        automod::Automod,
        cache::Cache,
        dashboard,
        deletions::Deletions,
        detection::{Accounts, Detecting},
        error_log::ErrorLog,
        gateway::{Event, Pulse},
        handling::{CommandAccess, Prompts, Registration},
        highlights::Highlights,
        infractions::Following,
        locks::Locks,
        media::{CleanupRules, Media},
        messages::Messages,
        plugins::Plugins,
        purge::Purging,
        quick_actions::QuickActions,
        reports::Reports,
        settings::Settings,
        slowmode::Slowmodes,
        transcripts::Transcripts,
    },
};
use fakes::{Asked, FakeDiscord};
pub use fakes::{FakeRelay, set_token};

/// The bot, and its application.
pub const ME: &str = "900000000000000009";
pub const GUILD: &str = "100000000000000001";
pub const CHANNEL: &str = "300000000000000001";
/// How long messages are kept, in milliseconds.
const KEPT: f64 = 7.0 * 86_400_000.0;

/// Who may use the commands for developers.
pub const DEVELOPER: &str = "400000000000000008";

/// A role that may time members out.
pub const MODERATORS: &str = "200000000000000002";

/// Prepares an empty database of a test's own.
pub async fn database(name: &str) -> Database {
    let server = postgres_server();
    let admin = Database::new(&format!("{server}/postgres")).unwrap();
    let mut attempts = 0;
    let mut connection = loop {
        match admin.get().await {
            Ok(connection) => break connection,
            Err(error) if attempts == 300 => panic!("PostgreSQL doesn't start: {error}"),
            Err(_) => attempts += 1,
        }
        sleep(Duration::from_millis(100)).await;
    };

    let create = format!("CREATE DATABASE {name}");
    connection.batch_execute(&create).await.unwrap();

    let address = format!("{server}/{name}");
    repaint_database::migrate(&address).await.unwrap();

    Database::new(&address).unwrap()
}

/// Saves the settings of the server that tests are in.
pub async fn save_settings(database: &Database, data: &Value) {
    let mut connection = database.get().await.unwrap();
    diesel::insert_into(config::table)
        .values((config::id.eq(GUILD), config::data.eq(data)))
        .on_conflict(config::id)
        .do_update()
        .set(config::data.eq(data))
        .execute(&mut connection)
        .await
        .unwrap();
}

/// Adds to the settings of the server that tests are in.
pub async fn change_settings(app: &App, change: impl FnOnce(&mut Value) + Send) {
    let id = GUILD.parse().unwrap();
    let settings = app.settings.guild(id).await.unwrap();
    let mut data = serde_json::to_value(&settings.data).unwrap();
    change(&mut data);
    let data = repaint_config::Guild::read(data).unwrap();
    app.settings
        .change_guild(id, |own| *own = data)
        .await
        .unwrap();
}

/// Connects to the tests' Redis once something asks for it.
fn redis_connection() -> ConnectionManager {
    let address = format!("redis://{}", repaint_service::testing::redis_server());
    let client = redis::Client::open(address).unwrap();
    ConnectionManager::new_lazy_with_config(client, ConnectionManagerConfig::new()).unwrap()
}

/// Repaint in one server, with a stand-in for Discord.
pub async fn app(name: &str) -> (Arc<App>, FakeDiscord) {
    let (app, discord, _) = app_with_messages(name).await;
    (app, discord)
}

/// The same, with a stand-in for the relay whose messages the test can set.
pub async fn app_with_messages(name: &str) -> (Arc<App>, FakeDiscord, FakeRelay) {
    let (relay, address) = FakeRelay::start().await;
    let database = database(name).await;
    let cache = Arc::new(Cache::new());
    let fake = FakeDiscord::start().await;
    let discord = Arc::new(fake.client(&cache));
    let errors = Arc::new(ErrorLog::new(database.clone(), false));
    let settings = Arc::new(Settings::new(
        database.clone(),
        Arc::clone(&cache),
        Arc::clone(&errors),
        mpsc::unbounded_channel().0,
        mpsc::unbounded_channel().0,
    ));

    let ready = json!({
        "user": { "id": ME, "username": "Repaint" }, "application": { "id": ME },
    });

    // Send Messages, Embed Links and Use Application Commands.
    let everyone = (1_u64 << 11 | 1 << 14 | 1 << 31).to_string();
    let guild = json!({
        "id": GUILD, "name": "Paints", "owner_id": "5",
        "roles": [
            { "id": GUILD, "name": "@everyone", "position": 0, "permissions": everyone },
            {
                "id": MODERATORS, "name": "Moderators", "position": 1,
                "permissions": (1_u64 << 40).to_string(),
            },
        ],
        "channels": [{ "id": CHANNEL, "type": 0, "name": "general" }],
        "members": [{ "user": { "id": ME, "username": "Repaint", "bot": true }, "roles": [] }],
    });

    cache.apply("READY", &ready.to_string()).unwrap();
    cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();

    let registration = Registration::new(
        Arc::clone(&cache),
        database.clone(),
        Arc::clone(&discord),
        Arc::clone(&settings),
    );

    let instance = crate::lib::settings::example();
    let app = Arc::new_cyclic(|own| App {
        own: own.clone(),
        access: CommandAccess::default(),
        audit: Arc::new(AuditLog::new(database.clone(), Arc::clone(&settings))),
        automod: Automod::start().unwrap(),
        cache,
        cleanup_rules: CleanupRules::default(),
        clears: Prompts::default(),
        dashboard: dashboard::Api::from_environment().unwrap(),
        database,
        deletions: Deletions::default(),
        detecting: Detecting::new(
            instance.detection,
            instance.plugins,
            Accounts::from_environment().unwrap(),
        ),
        developers: vec![DEVELOPER.parse().unwrap()],
        discord,
        downloads: crate::lib::discord::downloader().unwrap(),
        errors,
        following: Following::default(),
        highlights: Highlights::default(),
        locks: Locks::default(),
        media: Media::new(),
        messages: Messages::at(address, Arc::clone(&settings), KEPT).unwrap(),
        open_clears: Prompts::default(),
        pulse: Pulse::default(),
        purging: Purging::default(),
        redis: redis_connection(),
        registration: Arc::new(registration),
        quick_actions: QuickActions::default(),
        reports: Reports::default(),
        settings,
        plugins: Plugins::from_environment().unwrap(),
        shard_count: 1,
        slowmodes: Slowmodes::default(),
        tasks: TaskTracker::new(),
        templates: Prompts::default(),
        transcripts: Transcripts::new(None, None),
    });

    (app, fake, relay)
}

/// A message from a member in the server's channel, as Discord sends it.
pub fn message(content: &str, roles: &[&str]) -> Value {
    json!({
        "id": "1000000000000000001", "guild_id": GUILD, "channel_id": CHANNEL,
        "content": content,
        "author": { "id": "400000000000000004", "username": "ada" },
        "member": { "roles": roles, "joined_at": "2024-01-01T00:00:00+00:00" },
    })
}

/// Makes the ID of something from a while ago, in milliseconds.
pub fn recent_id(age: i64) -> String {
    let time = jiff::Timestamp::now().as_millisecond() - age - 1_420_070_400_000;
    (time << 22).to_string()
}

/// A stored message in the server's channel.
pub fn stored(id: &str, author_id: &str, content: &str) -> StoredMessage {
    StoredMessage {
        id: id.to_owned(),
        guild_id: GUILD.to_owned(),
        author_id: author_id.to_owned(),
        channel_id: CHANNEL.to_owned(),
        sticker_id: None,
        created_at: crate::lib::utils::created_at(
            id.parse::<crate::lib::utils::MessageId>().unwrap(),
        ),
        reference_id: None,
        attachment_urls: "[]".to_owned(),
        embeds: "[]".to_owned(),
        components: "[]".to_owned(),
        content: Some(content.to_owned()),
        deleted: false,
        format: 1,
        author_bot: false,
    }
}

// A server where everything is logged, to send events to.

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
