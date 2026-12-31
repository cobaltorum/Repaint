//! Everything about stored messages. Nothing else reads or changes them.

mod cleanup;
mod database;
mod events;
mod requests;
mod shard;
mod stats;
mod store;
#[cfg(test)]
mod tests;

use std::{sync::Arc, time::Duration};

use redis::aio::ConnectionManager;
use repaint_service::{Address, environment, info, listen, log};
use tokio::task::JoinHandle;

use crate::stream::{read_ends, stream_key};
use cleanup::Cleanup;
use database::{Database, DatabaseError, migrate};
use requests::Context;
pub use shard::Saves;
use shard::{Options, Shard};
use stats::Stats;
use store::Store;

/// The settings for stored messages, read from the environment.
pub struct Settings {
    database_url: String,
    options: Options,
}

impl Settings {
    pub fn read() -> Result<Self, String> {
        let number = environment::number;

        Ok(Self {
            database_url: environment::text("MESSAGES_DATABASE_URL")
                .ok_or("Set MESSAGES_DATABASE_URL.")?,
            options: Options {
                batch_size: number("MESSAGES_BATCH_SIZE", 500, 1, 5_000)? as usize,
                capacity: number("MESSAGES_QUEUE_CAPACITY", 4_096, 1, 1_000_000)? as usize,
                patience: Duration::from_millis(number(
                    "MESSAGES_READ_BARRIER_MS",
                    1_000,
                    0,
                    10_000,
                )?),
            },
        })
    }
}

/// The running half of the relay that keeps messages.
pub struct Messages {
    /// Where each shard's events go to be saved, by its ID.
    pub saves: Vec<Saves>,
    pub shards: Vec<JoinHandle<()>>,
    pub context: Context,
}

/// Prepares the messages database and starts each shard's queue.
///
/// # Errors
///
/// Returns an error when the database's tables can't be prepared or Redis can't be read.
pub async fn start(
    settings: &Settings,
    redis: &ConnectionManager,
    namespace: &str,
    shard_count: u32,
) -> Result<Messages, String> {
    let open = || Database::new(settings.database_url.clone());
    let migrated = migrate(&mut open()).await;
    let changes = migrated
        .map_err(|DatabaseError(error)| format!("The messages database isn't ready: {error}."))?;
    if changes > 0 {
        info!(
            "Updated the messages database's tables with {}.",
            log::plural(changes as u64, "change", "changes")
        );
    }

    let stats = Arc::new(Stats::default());
    let (mut saves, mut shards, mut requests) = (Vec::new(), Vec::new(), Vec::new());

    for shard_id in 0..shard_count {
        let key = stream_key(namespace, shard_id);
        let ends = read_ends(&mut redis.clone(), &key).await?;
        let (shard, saving, asking) = Shard::new(
            shard_id,
            Store::new(open(), shard_id, shard_count),
            (redis.clone(), key),
            ends.map(|(_, newest)| newest).unwrap_or_default(),
            settings.options.clone(),
            Arc::clone(&stats),
        );

        shards.push(tokio::spawn(shard.run()));
        saves.push(saving);
        requests.push(asking);
    }

    Ok(Messages {
        saves,
        shards,
        context: Context {
            shards: requests.into(),
            cleanup: Arc::new(Cleanup::new(open())),
            stats,
        },
    })
}

/// Answers the core's requests until listening fails.
pub async fn answer(context: Context) -> std::io::Result<()> {
    listen(Address::read("messages"), move |stream| {
        requests::serve(stream, context.clone())
    })
    .await
}
