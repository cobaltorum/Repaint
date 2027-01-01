//! Repaint's relay: the only program connected to Discord, and the only one that touches stored
//! messages. It passes Discord's events on through Redis, and keeps servers' messages.

mod gateway;
mod messages;
mod statuses;
#[cfg(test)]
mod tests;

use std::{io, process::ExitCode, time::Duration};

use redis::aio::ConnectionManagerConfig;
use repaint_service::{environment, error, info, log, shutdown_signal, warning};
use tokio::{
    sync::watch,
    time::{self, timeout},
};

use gateway::Gateway;
use messages::Messages;
use statuses::Statuses;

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
            error!("The relay stopped: {failure}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let settings = gateway::Settings::read()?;
    let message_settings = messages::Settings::read()?;
    let summary_every = Duration::from_secs(environment::number(
        "MESSAGES_LOG_INTERVAL_SECONDS",
        300,
        0,
        86_400,
    )?);

    let client = redis::Client::open(settings.redis_url.as_str())
        .map_err(|error| format!("GATEWAY_REDIS_URL can't be used: {error}."))?;

    info!(
        "Repaint relay starting: {}, Redis at {}, namespace {}.",
        log::plural(u64::from(settings.shard_count), "shard", "shards"),
        client.get_connection_info().addr(),
        settings.namespace
    );

    // A batch of events can be large, so answers get longer than the usual half a second.
    let config = ConnectionManagerConfig::new()
        .set_max_delay(Duration::from_secs(2))
        .set_connection_timeout(Some(Duration::from_secs(5)))
        .set_response_timeout(Some(Duration::from_secs(10)));
    let redis = client
        .get_connection_manager_with_config(config)
        .await
        .map_err(|error| format!("Redis can't be reached: {error}."))?;

    let http = reqwest::Client::new();
    let queue = gateway::session_queue(&http, &settings.token).await?;
    let statuses = (settings.wants_statuses
        && gateway::allows_presences(&http, &settings.token).await)
        .then(|| Statuses::new(redis.clone(), settings.namespace.clone()));

    // The servers that read statuses are known before any of them loads.
    let refreshing = match &statuses {
        Some(statuses) => Some(statuses.start().await),
        None => None,
    };

    let Messages {
        saves,
        shards: storing,
        context,
    } = messages::start(
        &message_settings,
        &redis,
        &settings.namespace,
        settings.shard_count,
    )
    .await?;

    let (stop, stopping) = watch::channel(false);
    let gateway = Gateway {
        token: settings.token,
        namespace: settings.namespace,
        shard_count: settings.shard_count,
        client,
        redis,
        queue,
        statuses: statuses.clone(),
        url: None,
    };

    let mut shards = gateway.start(saves, &stopping);
    let stats = context.stats.clone();
    let answering = tokio::spawn(messages::answer(context));
    let summarizing = (!summary_every.is_zero()).then(|| {
        tokio::spawn(async move {
            loop {
                time::sleep(summary_every).await;
                let summary = stats.take();
                let line = summary.describe(summary_every);

                if summary.has_problems() {
                    warning!("{line}");
                } else {
                    info!("{line}");
                }
            }
        })
    });

    let answering_stop = answering.abort_handle();

    let result = tokio::select! {
        ended = answering => Err(match ended {
            Ok(Err(error)) => format!("The socket for requests about messages can't be used: {error}."),
            _ => "The socket for requests about messages closed.".to_owned(),
        }),
        Some(ended) = shards.join_next() => match ended {
            Ok(result) => result.and(Err("A shard stopped.".to_owned())),
            Err(error) => Err(format!("A shard crashed: {error}.")),
        },
        () = shutdown_signal() => {
            info!("Stopping: writing the last events and messages.");
            Ok(())
        }
    };

    let _ = stop.send(true);
    let stopped = timeout(SHUTDOWN_TIMEOUT, async {
        while shards.join_next().await.is_some() {}

        answering_stop.abort();

        if let Some(refreshing) = refreshing {
            refreshing.abort();
        }

        if let Some(statuses) = statuses {
            statuses.stop().await;
        }

        // These end by themselves once the last events are saved.
        for shard in storing {
            let _ = shard.await;
        }
    })
    .await;

    if let Some(summarizing) = summarizing {
        summarizing.abort();
    }

    if stopped.is_err() {
        warning!(
            "Stopped before everything was saved. The rest is read from Redis on the next start."
        );
    }

    info!("The relay stopped.");

    result
}
