//! Discord's events, which the relay leaves in one Redis stream per shard. Each shard is read in
//! order: every event changes the cache, and then goes to what handles it.

pub mod pulse;
mod reader;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use repaint_service::environment;
use serde_json::value::RawValue;
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
};

use crate::cache::{Cache, Change};
use reader::Reader;

/// The name of the event that's made up once everything a shard missed is in the cache. Those
/// events themselves aren't passed on.
pub const CAUGHT_UP: &str = "CAUGHT_UP";

/// Something that happened on Discord while Repaint was running.
#[derive(Debug)]
pub struct Event {
    /// Its name, such as `MESSAGE_CREATE`.
    pub kind: Box<str>,
    /// What Discord sent with it.
    pub data: Box<RawValue>,
    /// What it changed in the cache.
    pub change: Change,
}

/// Where the relay leaves events.
pub struct Settings {
    pub redis_url: String,
    pub namespace: String,
    pub shard_count: u32,
}

impl Settings {
    /// Reads the settings from the environment.
    ///
    /// # Errors
    ///
    /// Returns an error naming the variable that's missing or wrong.
    pub fn read() -> Result<Self, String> {
        Ok(Self {
            redis_url: environment::text("GATEWAY_REDIS_URL")
                .ok_or("GATEWAY_REDIS_URL is missing.")?,
            namespace: environment::namespace()?,
            shard_count: environment::number("SHARD_COUNT", 1, 1, 65_535)? as u32,
        })
    }
}

/// Reads every shard until told to stop, and then saves what's remembered for the next start.
///
/// # Arguments
///
/// * `events` - Gets each event in its shard's order. While it's full, reading waits, and events
///   stay in Redis.
pub fn start(
    client: &redis::Client,
    settings: &Settings,
    cache: &Arc<Cache>,
    events: &mpsc::Sender<Event>,
    stopping: &watch::Receiver<bool>,
) -> JoinSet<()> {
    let mut shards = JoinSet::new();

    for shard_id in 0..settings.shard_count {
        let reader = Reader::new(
            client.clone(),
            &settings.namespace,
            (shard_id, settings.shard_count),
            Arc::clone(cache),
            events.clone(),
        );
        shards.spawn(reader.run(stopping.clone()));
    }
    shards
}
