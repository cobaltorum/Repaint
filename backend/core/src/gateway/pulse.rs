//! Watches the relay's heartbeats, which say that it's alive and how long Discord takes to answer
//! it. Events alone don't, since a quiet server has none.

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use redis::Client;
use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};
use serde::Deserialize;
use tokio::time;

/// How long a shard may be silent. The relay sends a heartbeat every 5 seconds.
const QUIET_AFTER: Duration = Duration::from_secs(20);

const CHECK_EVERY: Duration = Duration::from_secs(5);

const RETRY_DELAY: Duration = Duration::from_secs(1);

/// What the relay said last about each shard.
#[derive(Default)]
pub struct Pulse {
    latencies: Mutex<HashMap<u32, f64>>,
}

/// A heartbeat, among other things that are announced on the same channel.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Announcement<'a> {
    kind: &'a str,
    shard_id: u32,
    latency: Option<f64>,
}

struct Shard {
    heard_at: Instant,
    is_quiet: bool,
}

impl Pulse {
    /// Gets how long Discord takes to answer, in milliseconds, on average over every shard.
    pub fn latency(&self) -> f64 {
        let latencies = self.lock();
        if latencies.is_empty() {
            return 0.0;
        }
        latencies.values().sum::<f64>() / latencies.len() as f64
    }

    /// Listens for as long as the program runs.
    pub async fn watch(&self, client: &Client, namespace: &str, shard_count: u32) -> Infallible {
        let channels: Vec<_> = (0..shard_count)
            .map(|shard_id| format!("{namespace}:{{shard:{shard_id}}}:events"))
            .collect();
        let new = || Shard {
            heard_at: Instant::now(),
            is_quiet: false,
        };
        let mut shards: HashMap<u32, Shard> = (0..shard_count).map(|id| (id, new())).collect();
        let mut outage = Outage::new("trying again every second");

        loop {
            let Err(error) = self
                .listen(client, &channels, &mut shards, &mut outage)
                .await;
            if let Some(progress) = outage.fail() {
                warning!("The relay's heartbeats can't be heard ({error}); {progress}.");
            }
            time::sleep(RETRY_DELAY).await;
            // Nothing could be heard meanwhile, which isn't the relay's fault.
            for shard in shards.values_mut() {
                shard.heard_at = Instant::now();
            }
        }
    }

    async fn listen(
        &self,
        client: &Client,
        channels: &[String],
        shards: &mut HashMap<u32, Shard>,
        outage: &mut Outage,
    ) -> Result<Infallible, redis::RedisError> {
        let mut redis = client.get_async_pubsub().await?;
        redis.subscribe(channels).await?;
        if let Some(lasted) = outage.recover() {
            info!(
                "The relay's heartbeats are heard again after {}.",
                log::duration(lasted)
            );
        }

        let mut announcements = redis.on_message();
        let mut checks = time::interval(CHECK_EVERY);
        loop {
            tokio::select! {
                announcement = announcements.next() => {
                    let Some(announcement) = announcement else {
                        let closed = std::io::Error::other("the connection closed");
                        return Err(closed.into());
                    };
                    self.hear(announcement.get_payload_bytes(), shards);
                }
                _ = checks.tick() => find_quiet(shards),
            }
        }
    }

    fn hear(&self, announcement: &[u8], shards: &mut HashMap<u32, Shard>) {
        let Ok(heartbeat) = serde_json::from_slice::<Announcement<'_>>(announcement) else {
            return;
        };
        let (Some(latency), Some(shard)) = (heartbeat.latency, shards.get_mut(&heartbeat.shard_id))
        else {
            return;
        };
        if heartbeat.kind != "heartbeat" {
            return;
        }

        self.lock().insert(heartbeat.shard_id, latency);
        if shard.is_quiet {
            info!(
                "The relay is heard again for shard {} after {}.",
                heartbeat.shard_id,
                log::duration(shard.heard_at.elapsed())
            );
        }
        *shard = Shard {
            heard_at: Instant::now(),
            is_quiet: false,
        };
    }

    // Nothing panics halfway through a change, so what a poisoned lock holds is still right.
    fn lock(&self) -> MutexGuard<'_, HashMap<u32, f64>> {
        self.latencies
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// Logs each shard once when the relay stopped being heard for it.
fn find_quiet(shards: &mut HashMap<u32, Shard>) {
    for (id, shard) in shards {
        if !shard.is_quiet && shard.heard_at.elapsed() > QUIET_AFTER {
            shard.is_quiet = true;
            warning!(
                "The relay hasn't been heard for shard {id} in {}. Check that it's running; events wait in Redis or at Discord meanwhile.",
                log::duration(shard.heard_at.elapsed())
            );
        }
    }
}
