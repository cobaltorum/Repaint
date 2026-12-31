//! Commands, moderation, automod, and the dashboard and Plugin APIs.

// The features that use the rest of the cache are still being ported.
#![allow(dead_code)]

mod cache;
mod error_log;
mod gateway;
mod ids;
mod images;
mod media;
mod messages;
mod plans;
mod settings;
mod socket;

use std::{io, process::ExitCode, sync::Arc, time::Duration};

use repaint_database::Database;
use repaint_service::{environment, error, info, log, shutdown_signal, warning};
use tokio::{
    sync::{mpsc, watch},
    time::{self, timeout},
};

use cache::Cache;
use error_log::ErrorLog;
use gateway::pulse::Pulse;
use media::Media;
use messages::Messages;
use settings::Settings;
use socket::RequestError;

/// How many events may wait to be handled. The rest wait in Redis.
const EVENT_CAPACITY: usize = 1_000;

/// How often members and users nobody asked for are forgotten.
const FORGET_EVERY: Duration = Duration::from_secs(60);

/// How long shutting down may take before the process exits anyway.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(15);

const RELAY_RETRY_DELAY: Duration = Duration::from_secs(1);

fn main() -> ExitCode {
    // Load the file before the runtime starts its threads, since setting variables isn't safe
    // while other threads might read them.
    let started = environment::load_file(env!("CARGO_MANIFEST_DIR")).and_then(|()| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?
            .block_on(run())
            .map_err(io::Error::other)
    });

    match started {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            error!("The core stopped: {failure}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let settings = gateway::Settings::read()?;
    let instance = settings::instance::load()?;
    let database_url = environment::text("DATABASE_URL").ok_or("DATABASE_URL is missing.")?;
    let logs_problems = environment::text("BOT_ERRORS_LOG_TO_CONSOLE").as_deref() == Some("true");
    let client = redis::Client::open(settings.redis_url.as_str())
        .map_err(|error| format!("GATEWAY_REDIS_URL can't be used: {error}."))?;

    info!(
        "Repaint core starting: {}, Redis at {}, namespace {}.",
        log::plural(u64::from(settings.shard_count), "shard", "shards"),
        client.get_connection_info().addr(),
        settings.namespace
    );

    let applied = repaint_database::migrate(&database_url).await?;
    if applied == 0 {
        info!("The database is up to date.");
    }
    let database = Database::new(&database_url)?;
    let redis = client
        .get_connection_manager()
        .await
        .map_err(|error| format!("Redis can't be reached: {error}."))?;

    let cache = Arc::new(Cache::new());
    let errors = Arc::new(ErrorLog::new(database.clone(), logs_problems));
    let saving_errors = tokio::spawn({
        let errors = Arc::clone(&errors);
        async move { errors.run().await }
    });

    let (media, changed_media) = mpsc::unbounded_channel();
    let publishing = tokio::spawn(settings::publish_media_settings(
        redis,
        settings.namespace.clone(),
        changed_media,
    ));
    let everyones = Arc::new(Settings::new(
        database,
        Arc::clone(&cache),
        Arc::clone(&errors),
        media,
    ));
    let listening = tokio::spawn({
        let everyones = Arc::clone(&everyones);
        async move {
            let channels = [settings::GUILD_CHANGED, settings::USER_CHANGED];
            let handle = |notice| everyones.handle(notice);
            repaint_database::listen(&database_url, &channels, handle).await
        }
    });

    let forgetting = tokio::spawn({
        let cache = Arc::clone(&cache);
        async move {
            loop {
                time::sleep(FORGET_EVERY).await;
                cache.forget_unused();
            }
        }
    });

    let messages = Messages::new(everyones, instance.database.messages.ttl)?;
    let _media = Media::new();
    wait_for_relay(&messages).await?;

    let pulse = Arc::new(Pulse::default());
    let watching = tokio::spawn({
        let (client, namespace) = (client.clone(), settings.namespace.clone());
        async move { pulse.watch(&client, &namespace, settings.shard_count).await }
    });

    let (stop, stopping) = watch::channel(false);
    let (events, mut arriving) = mpsc::channel(EVENT_CAPACITY);
    let mut shards = gateway::start(&client, &settings, &cache, &events, &stopping);
    // Nothing handles events yet.
    let handling = tokio::spawn(async move { while arriving.recv().await.is_some() {} });

    let result = tokio::select! {
        Some(ended) = shards.join_next() => Err(match ended {
            Ok(()) => "A shard stopped.".to_owned(),
            Err(error) => format!("A shard crashed: {error}."),
        }),
        () = shutdown_signal() => {
            info!("Stopping: saving what's known about servers.");
            Ok(())
        }
    };

    let _ = stop.send(true);
    let stopped = timeout(SHUTDOWN_TIMEOUT, async {
        while shards.join_next().await.is_some() {}
        errors.flush().await;
    })
    .await;
    for task in [forgetting, handling, saving_errors, publishing] {
        task.abort();
    }
    listening.abort();
    watching.abort();

    if stopped.is_err() {
        warning!("Stopped before everything was saved. The rest is rebuilt on the next start.");
    }
    info!("The core stopped.");
    result
}

/// Waits until the relay answers, since it may still be starting.
async fn wait_for_relay(messages: &Messages) -> Result<(), String> {
    loop {
        match messages.connect().await {
            Ok(()) => return Ok(()),
            Err(error @ RequestError::WrongVersion { .. }) => return Err(format!("{error}.")),
            // The socket logs what's wrong.
            Err(_) => time::sleep(RELAY_RETRY_DELAY).await,
        }
    }
}
