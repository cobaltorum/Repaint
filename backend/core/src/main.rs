//! Commands, moderation, automod, and the dashboard and Plugin APIs.

// The features that use the rest of the cache are still being ported.
#![allow(dead_code)]

mod actions;
mod app;
mod audit_log;
mod automod;
mod ban_requests;
mod busy;
mod cache;
mod commands;
mod components;
mod custom_commands;
mod deletions;
mod discord;
mod error_log;
mod events;
mod gateway;
mod handling;
mod highlights;
mod ids;
mod images;
mod infractions;
mod jobs;
mod join_protection;
mod locks;
mod logging;
mod media;
mod messages;
mod nicknames;
mod notes;
mod order;
mod permissions;
mod plans;
mod purge;
mod quick_actions;
mod recent;
mod reports;
mod reviews;
mod search;
mod settings;
mod slowmode;
mod socket;
mod sql;
mod storage;
#[cfg(test)]
mod testing;
mod text;
mod transcripts;
mod variables;

use std::{io, process::ExitCode, sync::Arc, time::Duration};

use repaint_database::Database;
use repaint_service::{environment, error, info, log, shutdown_signal, warning};
use tokio::{
    sync::{mpsc, watch},
    time::{self, timeout},
};
use tokio_util::task::TaskTracker;

use app::App;
use audit_log::AuditLog;
use automod::Automod;
use cache::Cache;
use deletions::Deletions;
use discord::Discord;
use error_log::ErrorLog;
use gateway::pulse::Pulse;
use handling::{CommandAccess, Prompts, Registration};
use highlights::Highlights;
use infractions::Following;
use locks::Locks;
use media::Media;
use messages::Messages;
use purge::Purging;
use quick_actions::QuickActions;
use reports::Reports;
use settings::Settings;
use slowmode::Slowmodes;
use socket::RequestError;
use storage::CleanupRules;
use transcripts::Transcripts;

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
    let token = environment::text("BOT_TOKEN").ok_or("BOT_TOKEN is missing.")?;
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
        redis.clone(),
        settings.namespace.clone(),
        changed_media,
    ));
    let everyones = Arc::new(Settings::new(
        database.clone(),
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

    let messages = Messages::new(Arc::clone(&everyones), instance.database.messages.ttl)?;
    wait_for_relay(&messages).await?;

    let discord = Arc::new(Discord::new(&token, Arc::clone(&cache))?);
    let registration = Arc::new(Registration::new(
        Arc::clone(&cache),
        database.clone(),
        Arc::clone(&discord),
        Arc::clone(&everyones),
    ));
    let audit = Arc::new(AuditLog::new(database.clone(), Arc::clone(&everyones)));
    let tasks = TaskTracker::new();
    let transcripts = Transcripts::from_environment()?;
    let downloads = discord::downloader()?;
    let automod = Automod::start()
        .map_err(|error| format!("The automod threads can't be started: {error}."))?;
    let app = Arc::new_cyclic(|own| App {
        own: own.clone(),
        access: CommandAccess::default(),
        audit: Arc::clone(&audit),
        automod,
        cache: Arc::clone(&cache),
        cleanup_rules: CleanupRules::default(),
        clears: Prompts::default(),
        database,
        deletions: Deletions::default(),
        discord,
        downloads,
        errors: Arc::clone(&errors),
        following: Following::default(),
        highlights: Highlights::default(),
        locks: Locks::default(),
        media: Media::new(),
        messages,
        open_clears: Prompts::default(),
        pulse: Pulse::default(),
        purging: Purging::default(),
        redis,
        registration: Arc::clone(&registration),
        quick_actions: QuickActions::default(),
        reports: Reports::default(),
        settings: everyones,
        slowmodes: Slowmodes::default(),
        tasks: tasks.clone(),
        transcripts,
    });
    let auditing = tokio::spawn({
        let audit = Arc::clone(&audit);
        async move { audit.run().await }
    });
    let jobs = tokio::spawn(jobs::run_all(Arc::clone(&app), instance.database));
    let registering = tokio::spawn(async move { registration.run().await });
    let watching = tokio::spawn({
        let (app, client) = (Arc::clone(&app), client.clone());
        let namespace = settings.namespace.clone();
        async move {
            let shards = settings.shard_count;
            app.pulse.watch(&client, &namespace, shards).await
        }
    });

    let (stop, stopping) = watch::channel(false);
    let (events, arriving) = mpsc::channel(EVENT_CAPACITY);
    let mut shards = gateway::start(&client, &settings, &cache, &events, &stopping);
    // Only the shards hold on to it from here, so handling ends once they do.
    drop(events);
    let mut handling = tokio::spawn(events::handle_all(app, arriving));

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

    jobs.abort();
    let _ = stop.send(true);
    let stopped = timeout(SHUTDOWN_TIMEOUT, async {
        while shards.join_next().await.is_some() {}
        let _ = (&mut handling).await;
        tasks.close();
        tasks.wait().await;
        audit.flush().await;
        errors.flush().await;
    })
    .await;
    for task in [forgetting, handling, registering, saving_errors, publishing] {
        task.abort();
    }
    auditing.abort();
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
