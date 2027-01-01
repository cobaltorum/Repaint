//! Settings from a real PostgreSQL, in a container that removes itself. They need Docker.

use std::{sync::Arc, time::Duration};

use diesel::QueryDsl;
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use repaint_config::{
    initial,
    tiers::{Limit, Tier},
};
use repaint_database::{
    Database, Notice,
    tables::{bot_error, config},
};
use repaint_responses::{Object, Rendered, definitions};
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::sleep};
use twilight_model::id::Id;

use super::save_settings as save;
use crate::{
    lib::{
        cache::Cache,
        error_log::{ErrorLog, Problem, Report},
        settings::{DEFAULT, *},
    },
    tests,
};

const GUILD: u64 = 100_000_000_000_000_001;

struct Setup {
    settings: Arc<Settings>,
    errors: Arc<ErrorLog>,
    database: Database,
    media: mpsc::UnboundedReceiver<MediaSettings>,
}

/// Prepares settings in an empty database of the test's own.
async fn set_up(name: &str) -> Setup {
    let database = tests::database(name).await;
    let cache = Arc::new(Cache::new());
    let ready = json!({
        "user": { "id": "9", "username": "Repaint", "avatar": "a_1" },
        "application": { "id": "9" },
    });
    let guild = json!({
        "id": GUILD.to_string(), "name": "Paints", "owner_id": "5", "icon": "abc", "roles": [],
        "preferred_locale": "de", "premium_subscription_count": 3,
    });
    cache.apply("READY", &ready.to_string()).unwrap();
    cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();

    let errors = Arc::new(ErrorLog::new(database.clone(), false));
    let (sender, media) = mpsc::unbounded_channel();
    let settings = Settings::new(
        database.clone(),
        cache,
        Arc::clone(&errors),
        sender,
        mpsc::unbounded_channel().0,
    );

    Setup {
        settings: Arc::new(settings),
        errors,
        database,
        media,
    }
}

fn changed() -> Notice {
    Notice::Received {
        channel: GUILD_CHANGED.to_owned(),
        payload: GUILD.to_string(),
    }
}

fn content(rendered: Rendered) -> Value {
    match rendered {
        Rendered::Ready { body, .. } => body["content"].clone(),
        other => panic!("it didn't render: {other:?}"),
    }
}

#[tokio::test]
async fn loads_settings_once_and_again_after_they_change() {
    let mut setup = set_up("settings").await;
    let id = Id::new(GUILD);

    let (first, second) = tokio::join!(setup.settings.guild(id), setup.settings.guild(id));
    let first = first.unwrap();
    assert!(Arc::ptr_eq(&first, &second.unwrap()));
    assert_eq!(first.data, initial());
    assert_eq!(first.plan.tier, Tier::Swatch);
    assert!(setup.media.recv().await.unwrap().saves_files);

    // The defaults were saved for a server that had none.
    let mut connection = setup.database.get().await.unwrap();
    let saved: Value = config::table
        .select(config::data)
        .first(&mut connection)
        .await
        .unwrap();
    assert_eq!(saved, *DEFAULT);

    let grant = format!(
        "INSERT INTO \"TierGrant\" (id, guild_id, tier, source, granted_by, expires_at) VALUES
            (1, '{GUILD}', 1, 'Manual', '5', now() + interval '1 second'),
            (2, '{GUILD}', 1, 'Manual', '5', now() - interval '1 day');
        INSERT INTO \"LimitOverride\" (guild_id, key, value, source, created_by)
            VALUES ('{GUILD}', 'media_file_bytes', 500000000, 'Developer', '5')"
    );

    connection.batch_execute(&grant).await.unwrap();
    save(
        &setup.database,
        &json!({ "transcripts": { "enabled": false } }),
    )
    .await;
    assert!(Arc::ptr_eq(
        &first,
        &setup.settings.guild(id).await.unwrap()
    ));

    setup.settings.handle(changed());
    let told = setup.media.recv().await.unwrap();
    assert_eq!((told.saves_files, told.max_bytes), (false, 500_000_000));
    let paid = setup.settings.guild(id).await.unwrap();
    assert_eq!(paid.plan.tier, Tier::Paintbrush);

    // The plan ends without anyone saying so.
    sleep(Duration::from_millis(1_100)).await;
    let after = setup.settings.guild(id).await.unwrap();
    assert_eq!(after.plan.tier, Tier::Swatch);
    assert_eq!(after.limit(Limit::MediaFileBytes), 500_000_000);
}

#[tokio::test]
async fn replaces_broken_settings_and_logs_it() {
    let setup = set_up("broken_settings").await;
    save(&setup.database, &json!({ "transcripts": "on" })).await;

    let id = Id::new(GUILD);
    assert_eq!(setup.settings.guild(id).await.unwrap().data, initial());
    setup.settings.handle(Notice::Missed);
    assert_eq!(setup.settings.guild(id).await.unwrap().data, initial());
    assert!(setup.errors.flush().await);
    setup.errors.record(Report::new(
        id,
        Problem::InvalidConfiguration,
        "Load the saved guild configuration.",
    ));
    assert!(setup.errors.flush().await);

    let mut connection = setup.database.get().await.unwrap();
    let logged: Vec<(String, i32)> = bot_error::table
        .select((bot_error::code, bot_error::occurrences))
        .load(&mut connection)
        .await
        .unwrap();
    assert_eq!(logged, [("invalid_configuration".to_owned(), 3)]);
}

#[tokio::test]
async fn sends_a_servers_own_messages() {
    let setup = set_up("messages").await;
    let template =
        "${guild_name} ${guild_boost_count} ${guild_icon_url} ${bot_mention} ${response_namespace}";
    save(
        &setup.database,
        &json!({
            "responses": { "overrides": [
                { "key": "ping.done", "template": { "content": template } },
            ] },
            "automod": { "messages": [{ "id": "hello", "template": { "content": "Hi" } }] },
            "infractions": { "actions": { "Ban": [
                { "type": "CreateMessage", "channel_id": "123456789012345678",
                    "template": { "content": "${target_id} is gone" } },
            ] } },
        }),
    )
    .await;
    let settings = setup.settings.guild(Id::new(GUILD)).await.unwrap();

    let variables = definitions()["ping.done"].variables.examples();
    let sent = settings.render("ping.done", variables.clone()).unwrap();
    let expected = format!("Paints 3 https://cdn.discordapp.com/icons/{GUILD}/abc.webp <@9> ping");
    assert_eq!(content(sent), expected);
    let default = settings.render_default("ping.done", variables).unwrap();
    assert!(
        !matches!(&default, Rendered::Ready { body, .. } if body.get("content") == Some(&expected.into()))
    );

    let sent = settings.render_automod("hello", Object::new()).unwrap();
    assert_eq!(content(sent.unwrap()), "Hi");
    assert!(
        settings
            .render_automod("bye", Object::new())
            .unwrap()
            .is_none()
    );
    let variables = repaint_config::INFRACTION_VARIABLES.examples();
    let sent = settings.render_infraction("Ban:0", variables).unwrap();
    assert!(
        content(sent.unwrap())
            .as_str()
            .unwrap()
            .ends_with(" is gone")
    );

    let missing = settings.render("ping.doen", Object::new()).unwrap_err();
    assert_eq!(missing, RenderError::Unknown("ping.doen".to_owned()));

    // Users have one message of their own.
    let user = setup.settings.user(Id::new(5)).await.unwrap();
    let variables = definitions()["highlights.notification"]
        .variables
        .examples();
    let sent = user.render_notification(Id::new(GUILD), variables).unwrap();
    assert!(matches!(sent, Rendered::Ready { .. }));
}
