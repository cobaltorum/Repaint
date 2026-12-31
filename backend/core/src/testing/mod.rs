//! What tests share: a database of their own, a stand-in for Discord, and everything on top. The
//! database runs in a container that removes itself, so these need Docker.

mod relay;
mod scene;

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
    audit_log::AuditLog,
    automod::Automod,
    cache::Cache,
    deletions::Deletions,
    discord::testing::FakeDiscord,
    error_log::ErrorLog,
    gateway::pulse::Pulse,
    handling::{CommandAccess, Prompts, Registration},
    highlights::Highlights,
    infractions::Following,
    locks::Locks,
    media::Media,
    messages::Messages,
    purge::Purging,
    quick_actions::QuickActions,
    reports::Reports,
    settings::Settings,
    slowmode::Slowmodes,
    storage::CleanupRules,
    transcripts::Transcripts,
};

pub use relay::{FakeRelay, set_token};
pub use scene::{HOOK, Scene, TARGET, scene};

/// The bot, and its application.
pub const ME: &str = "900000000000000009";
pub const GUILD: &str = "100000000000000001";
pub const CHANNEL: &str = "300000000000000001";
/// How long messages are kept, in milliseconds.
const KEPT: f64 = 7.0 * 86_400_000.0;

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
    let app = Arc::new_cyclic(|own| App {
        own: own.clone(),
        access: CommandAccess::default(),
        audit: Arc::new(AuditLog::new(database.clone(), Arc::clone(&settings))),
        automod: Automod::start().unwrap(),
        cache,
        cleanup_rules: CleanupRules::default(),
        clears: Prompts::default(),
        database,
        deletions: Deletions::default(),
        discord,
        downloads: crate::discord::downloader().unwrap(),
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
        slowmodes: Slowmodes::default(),
        tasks: TaskTracker::new(),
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
        created_at: crate::ids::created_at(id.parse::<crate::ids::MessageId>().unwrap()),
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
