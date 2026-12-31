//! Everything about stored messages. Nothing else reads or changes them.

mod cleanup;
mod events;
mod requests;
mod shard;
mod stats;
mod store;
#[cfg(test)]
pub(crate) mod tests;

use std::{fs, path::PathBuf, sync::Arc, time::Duration};

use redis::aio::ConnectionManager;
use repaint_service::{Address, environment, listen};
use tokio::task::JoinHandle;

use crate::stream::{read_ends, stream_key};
pub use events::{MessageEvent, parse_event};
pub use requests::Context;
pub use shard::Saves;
use shard::{Options, Shard};
use stats::Stats;
use store::Store;

/// The settings for stored messages, read from the environment.
pub struct Settings {
    directory: PathBuf,
    options: Options,
}

impl Settings {
    pub fn read() -> Result<Self, String> {
        let number = environment::number;

        Ok(Self {
            directory: environment::text("MESSAGES_DIRECTORY")
                .unwrap_or_else(|| "data/messages".to_owned())
                .into(),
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

/// Opens each shard's file and starts each shard's queue.
///
/// # Errors
///
/// Returns an error when a file can't be opened or Redis can't be read.
pub async fn start(
    settings: &Settings,
    redis: &ConnectionManager,
    namespace: &str,
    shard_count: u32,
) -> Result<Messages, String> {
    let folder = settings.directory.join(format!("shards-{shard_count}"));
    let problem = |error: String| {
        format!(
            "The message files in {} can't be used: {error}. Check that the folder is mounted and can be written to.",
            folder.display()
        )
    };
    fs::create_dir_all(&folder).map_err(|error| problem(error.to_string()))?;

    let stats = Arc::new(Stats::default());
    let (mut saves, mut shards, mut requests) = (Vec::new(), Vec::new(), Vec::new());

    for shard_id in 0..shard_count {
        let key = stream_key(namespace, shard_id);
        let ends = read_ends(&mut redis.clone(), &key).await?;
        let store = Store::open(&folder.join(format!("{shard_id}.db"))).map_err(problem)?;
        let position = store.cursor().map_err(problem)?.unwrap_or_default();
        let (shard, saving, asking) = Shard::new(
            shard_id,
            store,
            (redis.clone(), key),
            (position, ends.map(|(_, newest)| newest).unwrap_or_default()),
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
            directory: settings.directory.clone(),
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
