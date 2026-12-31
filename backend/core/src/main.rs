//! Commands, moderation, automod, and the dashboard and Plugin APIs.

// The features that use the rest of the cache are still being ported.
#![allow(dead_code)]

mod cache;
mod gateway;
mod ids;

use std::{io, process::ExitCode, sync::Arc, time::Duration};

use repaint_service::{environment, error, info, log, shutdown_signal, warning};
use tokio::{
    sync::{mpsc, watch},
    time::{self, timeout},
};

use cache::Cache;

/// How many events may wait to be handled. The rest wait in Redis.
const EVENT_CAPACITY: usize = 1_000;

/// How often members and users nobody asked for are forgotten.
const FORGET_EVERY: Duration = Duration::from_secs(60);

/// How long shutting down may take before the process exits anyway.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(15);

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
    let client = redis::Client::open(settings.redis_url.as_str())
        .map_err(|error| format!("GATEWAY_REDIS_URL can't be used: {error}."))?;

    info!(
        "Repaint core starting: {}, Redis at {}, namespace {}.",
        log::plural(u64::from(settings.shard_count), "shard", "shards"),
        client.get_connection_info().addr(),
        settings.namespace
    );

    let cache = Arc::new(Cache::new());
    let forgetting = tokio::spawn({
        let cache = Arc::clone(&cache);
        async move {
            loop {
                time::sleep(FORGET_EVERY).await;
                cache.forget_unused();
            }
        }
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
    })
    .await;
    forgetting.abort();
    handling.abort();

    if stopped.is_err() {
        warning!("Stopped before everything was saved. The rest is rebuilt on the next start.");
    }
    info!("The core stopped.");
    result
}
