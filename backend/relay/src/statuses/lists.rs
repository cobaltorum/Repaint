//! Which servers have custom statuses read, and how many statuses were left out for each. The
//! core lists the servers in Redis, and shows the counts.

use std::{
    collections::{HashMap, HashSet},
    mem,
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use redis::aio::ConnectionManager;
use repaint_service::{log, warning};
use tokio::{
    task::JoinHandle,
    time::{self, Instant},
};

use crate::statuses::Filter;

/// How often the list of servers is read.
const REFRESH_EVERY: Duration = Duration::from_secs(30);

/// How long a server stays listed after the core last listed it.
const LISTED_FOR: Duration = Duration::from_secs(90);

/// How long the list is trusted when it can't be read again.
const TRUSTED_FOR: Duration = Duration::from_secs(5 * 60);

const COUNTS_KEPT: Duration = Duration::from_secs(15 * 24 * 60 * 60);

/// What every shard's filter shares.
#[derive(Clone)]
pub struct Statuses {
    pub(super) shared: Arc<Shared>,
    redis: ConnectionManager,
    namespace: String,
}

#[derive(Default)]
pub(super) struct Shared {
    /// The servers, and when they were read.
    listed: RwLock<Option<(Instant, HashSet<u64>)>>,
    left_out: Mutex<HashMap<u64, u64>>,
}

impl Shared {
    pub fn is_listed(&self, guild_id: u64) -> bool {
        self.listed
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .is_some_and(|(read_at, guilds)| {
                read_at.elapsed() < TRUSTED_FOR && guilds.contains(&guild_id)
            })
    }

    pub fn list(&self, guilds: HashSet<u64>) {
        *self.listed.write().unwrap_or_else(PoisonError::into_inner) =
            Some((Instant::now(), guilds));
    }

    pub fn count_left_out(&self, guild_id: u64, count: u64) {
        let mut left_out = self.left_out.lock().unwrap_or_else(PoisonError::into_inner);
        *left_out.entry(guild_id).or_default() += count;
    }

    pub fn take_left_out(&self) -> HashMap<u64, u64> {
        mem::take(&mut *self.left_out.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

impl Statuses {
    pub fn new(redis: ConnectionManager, namespace: String) -> Self {
        Self {
            shared: Arc::default(),
            redis,
            namespace,
        }
    }

    /// Makes a shard's filter.
    pub fn filter(&self) -> Filter {
        Filter::new(Arc::clone(&self.shared))
    }

    /// Reads the list, and goes on reading it.
    pub async fn start(&self) -> JoinHandle<()> {
        let statuses = self.clone();
        statuses.refresh().await;

        tokio::spawn(async move {
            loop {
                time::sleep(REFRESH_EVERY).await;
                statuses.refresh().await;
            }
        })
    }

    /// Writes the last counts, and tells the core that statuses are no longer read.
    pub async fn stop(&self) {
        self.write_left_out().await;
        let told = redis::cmd("DEL")
            .arg(format!("{}:statuses:relay", self.namespace))
            .query_async::<()>(&mut self.redis.clone())
            .await;
        report(told);
    }

    async fn refresh(&self) {
        report(self.read_listed().await);
        self.write_left_out().await;
    }

    async fn read_listed(&self) -> redis::RedisResult<()> {
        let mut redis = self.redis.clone();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let guilds: Vec<String> = redis::cmd("ZRANGEBYSCORE")
            .arg(format!("{}:statuses:guilds", self.namespace))
            .arg(now.saturating_sub(LISTED_FOR).as_millis() as u64)
            .arg("+inf")
            .query_async(&mut redis)
            .await?;

        self.shared
            .list(guilds.iter().filter_map(|id| id.parse().ok()).collect());
        redis::cmd("SET")
            .arg(format!("{}:statuses:relay", self.namespace))
            .arg("1")
            .arg("PX")
            .arg(LISTED_FOR.as_millis() as u64)
            .query_async(&mut redis)
            .await
    }

    async fn write_left_out(&self) {
        let counts = self.shared.take_left_out();
        if counts.is_empty() {
            return;
        }

        let day = &log::timestamp(SystemTime::now())[..10];
        let key = format!("{}:statuses:dropped:{day}", self.namespace);
        let mut pipeline = redis::pipe();
        pipeline.atomic();
        for (guild_id, count) in &counts {
            pipeline
                .cmd("HINCRBY")
                .arg(&key)
                .arg(guild_id)
                .arg(count)
                .ignore();
        }
        pipeline
            .cmd("EXPIRE")
            .arg(&key)
            .arg(COUNTS_KEPT.as_secs())
            .ignore();

        let written = pipeline.query_async::<()>(&mut self.redis.clone()).await;
        if written.is_err() {
            for (guild_id, count) in counts {
                self.shared.count_left_out(guild_id, count);
            }
        }
        report(written);
    }
}

fn report(result: redis::RedisResult<()>) {
    if let Err(error) = result {
        warning!("Which servers have custom statuses read couldn't be updated in Redis ({error}).");
    }
}
