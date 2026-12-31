//! What tests share: a database of their own, a stand-in for Discord, and everything on top. The
//! database runs in a container that removes itself, so these need Docker.

use std::{sync::Arc, time::Duration};

use diesel::ExpressionMethods;
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use repaint_database::{Database, tables::config};
use repaint_service::testing::postgres_server;
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::sleep};

use crate::{
    app::App,
    cache::Cache,
    discord::testing::FakeDiscord,
    error_log::ErrorLog,
    gateway::pulse::Pulse,
    handling::{CommandAccess, Registration},
    media::Media,
    messages::Messages,
    settings::Settings,
};

/// The bot, and its application.
pub const ME: &str = "900000000000000009";
pub const GUILD: &str = "100000000000000001";
pub const CHANNEL: &str = "300000000000000001";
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

/// Repaint in one server, with a stand-in for Discord.
pub async fn app(name: &str) -> (Arc<App>, FakeDiscord) {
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
    let app = App {
        access: CommandAccess::default(),
        cache,
        database,
        discord,
        errors,
        media: Media::new(),
        messages: Messages::new(Arc::clone(&settings), 0.0).unwrap(),
        pulse: Pulse::default(),
        registration: Arc::new(registration),
        settings,
    };
    (Arc::new(app), fake)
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
