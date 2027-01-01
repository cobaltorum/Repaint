//! Buffering attachments for transcripts: each server's settings, a fair queue, a disk budget, and
//! the workers that download, trim, and upload.
//!
//! One server can't crowd out the others. Servers take turns in the queue, each may only have so
//! many attachments waiting, and each may only start so many trims every ten minutes. Disk is
//! reserved before a job starts, so a burst of large files waits instead of filling the disk.

use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use repaint_service::{info, log, storage::R2, warning};
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc, watch},
    time::Instant,
};

use crate::{
    fetch::Fetcher,
    gateway::NewAttachments,
    trim::{self, Job},
};

/// The limit on the Swatch tier, used for a server the core hasn't published settings for yet.
pub const FREE_MAX_BYTES: u64 = 50 * 1024 * 1024;

/// How long a server's settings are trusted before they're read again.
const SETTINGS_TTL: Duration = Duration::from_secs(60);

/// The most servers whose settings are cached at once.
const MAX_CACHED_GUILDS: usize = 50_000;

/// The most attachments one server may have waiting.
pub const MAX_QUEUED_PER_GUILD: usize = 50;

/// The most trims one server may start within [`TRIM_WINDOW`].
pub const MAX_TRIMS_PER_WINDOW: usize = 10;

/// The window trims are counted over.
pub const TRIM_WINDOW: Duration = Duration::from_secs(10 * 60);

/// How long one attachment may take from download to upload.
const JOB_TIMEOUT: Duration = Duration::from_secs(4 * 60);

/// How often skipped attachments are reported.
const SKIP_REPORT_INTERVAL: Duration = Duration::from_secs(60);

/// Messages the gateway readers dropped because the queue's intake was full.
static DROPPED: AtomicU64 = AtomicU64::new(0);

/// Counts a message whose attachments were dropped before reaching the queue.
pub fn count_dropped() {
    DROPPED.fetch_add(1, Ordering::Relaxed);
}

/// Reads a server's published settings: `[isEnabled, maxBytes]` as MessagePack. A server without
/// any keeps transcripts on at the Swatch limit, which is what a server without a configuration
/// gets.
pub fn parse_settings(value: Option<&[u8]>) -> (bool, u64) {
    value
        .and_then(|value| rmp_serde::from_slice::<(bool, u64)>(value).ok())
        .filter(|(_, max_bytes)| *max_bytes > 0)
        .unwrap_or((true, FREE_MAX_BYTES))
}

/// A server's settings, and when they were read.
type CachedSettings = ((bool, u64), std::time::Instant);

/// Each server's media settings, as the core publishes them to Redis.
pub struct GuildSettings {
    client: redis::Client,
    namespace: String,
    connection: tokio::sync::Mutex<Option<redis::aio::MultiplexedConnection>>,
    /// Each server's settings, and when they were read.
    cache: Mutex<HashMap<String, CachedSettings>>,
}

impl GuildSettings {
    pub fn new(client: redis::Client, namespace: String) -> Self {
        Self {
            client,
            namespace,
            connection: tokio::sync::Mutex::new(None),
            cache: Mutex::default(),
        }
    }

    /// Gets whether a server keeps transcripts, and its largest saved file.
    pub async fn get(&self, guild_id: &str) -> (bool, u64) {
        let cached = self
            .cache
            .lock()
            .expect("cache mutex poisoned")
            .get(guild_id)
            .copied();
        if let Some((settings, read)) = cached
            && read.elapsed() < SETTINGS_TTL
        {
            return settings;
        }

        let settings = match self.read(guild_id).await {
            Ok(value) => parse_settings(value.as_deref()),
            Err(error) => {
                warning!(
                    "Couldn't read guild {guild_id}'s media settings ({error}); using the Swatch limit."
                );
                *self.connection.lock().await = None;
                return parse_settings(None);
            }
        };

        let mut cache = self.cache.lock().expect("cache mutex poisoned");

        if cache.len() >= MAX_CACHED_GUILDS {
            cache.clear();
        }

        cache.insert(guild_id.to_owned(), (settings, std::time::Instant::now()));

        settings
    }

    /// Reads a server's settings key.
    async fn read(&self, guild_id: &str) -> Result<Option<Vec<u8>>, redis::RedisError> {
        let mut connection = self.connection.lock().await;
        if connection.is_none() {
            *connection = Some(self.client.get_multiplexed_async_connection().await?);
        }

        redis::cmd("GET")
            .arg(format!("{}:media:guild:{guild_id}", self.namespace))
            .query_async(connection.as_mut().expect("the connection was just made"))
            .await
    }
}

/// Why an attachment wasn't queued.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// Every server's attachments together filled the queue.
    QueueFull,
    /// The server already has as many waiting as it may.
    GuildQueueFull,
    /// The server started as many trims as it may within the window.
    TrimLimit,
}

/// Attachments waiting to be buffered, served one server at a time in turn.
pub struct Queue {
    state: Mutex<QueueState>,
    ready: Notify,
    max_total: usize,
}

#[derive(Default)]
struct QueueState {
    guilds: HashMap<String, VecDeque<Job>>,
    /// Servers with waiting attachments, in the order they're served.
    turns: VecDeque<String>,
    total: usize,
    /// When each server's recent trims were queued.
    trims: HashMap<String, VecDeque<Instant>>,
}

impl Queue {
    pub fn new(max_total: usize) -> Self {
        Self {
            state: Mutex::default(),
            ready: Notify::new(),
            max_total,
        }
    }

    /// Queues an attachment, or says why it can't be.
    pub fn push(&self, job: Job, now: Instant) -> Result<(), Refused> {
        let mut state = self.state.lock().expect("queue mutex poisoned");

        if state.total >= self.max_total {
            return Err(Refused::QueueFull);
        }
        if state
            .guilds
            .get(&job.guild_id)
            .is_some_and(|waiting| waiting.len() >= MAX_QUEUED_PER_GUILD)
        {
            return Err(Refused::GuildQueueFull);
        }

        if job.is_oversized() {
            let recent = state.trims.entry(job.guild_id.clone()).or_default();

            while recent
                .front()
                .is_some_and(|queued| *queued + TRIM_WINDOW <= now)
            {
                recent.pop_front();
            }

            if recent.len() >= MAX_TRIMS_PER_WINDOW {
                return Err(Refused::TrimLimit);
            }

            recent.push_back(now);
        }

        let guild_id = job.guild_id.clone();
        let waiting = state.guilds.entry(guild_id.clone()).or_default();

        waiting.push_back(job);

        if waiting.len() == 1 {
            state.turns.push_back(guild_id);
        }

        state.total += 1;
        drop(state);

        self.ready.notify_one();

        Ok(())
    }

    /// Forgets trim windows that have passed, so servers that stopped trimming don't stay in
    /// memory.
    pub fn forget_old_trims(&self, now: Instant) {
        self.state
            .lock()
            .expect("queue mutex poisoned")
            .trims
            .retain(|_, recent| {
                recent
                    .back()
                    .is_some_and(|queued| *queued + TRIM_WINDOW > now)
            });
    }

    /// Takes the next attachment, from the server whose turn it is.
    pub fn try_pop(&self) -> Option<Job> {
        let mut state = self.state.lock().expect("queue mutex poisoned");
        let guild_id = state.turns.pop_front()?;
        let waiting = state
            .guilds
            .get_mut(&guild_id)
            .expect("a server in turn has attachments waiting");
        let job = waiting
            .pop_front()
            .expect("a server in turn has attachments waiting");

        if waiting.is_empty() {
            state.guilds.remove(&guild_id);
        } else {
            state.turns.push_back(guild_id);
        }

        state.total -= 1;

        Some(job)
    }

    /// Waits for the next attachment.
    pub async fn pop(&self) -> Job {
        loop {
            let notified = self.ready.notified();
            if let Some(job) = self.try_pop() {
                return job;
            }
            notified.await;
        }
    }
}

/// Disk reserved for jobs in progress, counted in KiB.
#[derive(Clone)]
pub struct DiskBudget {
    permits: Arc<Semaphore>,
    total_kib: u64,
}

impl DiskBudget {
    pub fn new(bytes: u64) -> Self {
        let total_kib = (bytes / 1024).min(u64::from(u32::MAX));

        Self {
            permits: Arc::new(Semaphore::new(total_kib as usize)),
            total_kib,
        }
    }

    /// Reserves disk for a job, waiting while others hold it.
    ///
    /// # Returns
    ///
    /// The reservation, released when dropped, or None when the job needs more than the whole
    /// budget.
    pub async fn reserve(&self, bytes: u64) -> Option<OwnedSemaphorePermit> {
        let kib = bytes.div_ceil(1024);

        if kib > self.total_kib {
            return None;
        }

        self.permits
            .clone()
            .acquire_many_owned(kib as u32)
            .await
            .ok()
    }
}

/// Attachments skipped since the last report, by reason.
#[derive(Default)]
struct Skips {
    queue_full: AtomicU64,
    guild_full: AtomicU64,
    trim_limit: AtomicU64,
    too_large_for_disk: AtomicU64,
    failed: AtomicU64,
}

/// What the workers share.
pub struct Ingest {
    pub queue: Queue,
    pub settings: GuildSettings,
    pub fetcher: Fetcher,
    pub r2: R2,
    pub disk: DiskBudget,
    /// How many trims run at once.
    pub trims: Arc<Semaphore>,
    /// This binary, run as the decode worker.
    pub worker: PathBuf,
    skips: Skips,
}

impl Ingest {
    pub fn new(
        queue: Queue,
        settings: GuildSettings,
        r2: R2,
        disk: DiskBudget,
        trim_concurrency: usize,
        worker: PathBuf,
    ) -> Self {
        Self {
            queue,
            settings,
            fetcher: Fetcher::new(),
            r2,
            disk,
            trims: Arc::new(Semaphore::new(trim_concurrency)),
            worker,
            skips: Skips::default(),
        }
    }

    /// Queues the attachments the gateway readers find, in servers that keep transcripts.
    pub async fn intake(self: Arc<Self>, mut found: mpsc::Receiver<NewAttachments>) {
        while let Some(message) = found.recv().await {
            let (is_enabled, max_bytes) = self.settings.get(&message.guild_id).await;
            if !is_enabled {
                continue;
            }

            for attachment in message.attachments {
                let job = Job {
                    guild_id: message.guild_id.clone(),
                    attachment_id: attachment.id,
                    url: attachment.url,
                    size: attachment.size,
                    max_bytes,
                };

                let counter = match self.queue.push(job, Instant::now()) {
                    Ok(()) => continue,
                    Err(Refused::QueueFull) => &self.skips.queue_full,
                    Err(Refused::GuildQueueFull) => &self.skips.guild_full,
                    Err(Refused::TrimLimit) => &self.skips.trim_limit,
                };

                counter.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Runs one worker until the service stops.
    pub async fn work(self: Arc<Self>, mut stopping: watch::Receiver<bool>) {
        loop {
            let job = tokio::select! {
                job = self.queue.pop() => job,
                _ = stopping.changed() => return,
            };

            self.process(job).await;
        }
    }

    /// Downloads, trims when needed, and uploads one attachment.
    async fn process(&self, job: Job) {
        let Some(_disk) = self.disk.reserve(job.disk_needed()).await else {
            self.skips
                .too_large_for_disk
                .fetch_add(1, Ordering::Relaxed);
            return;
        };

        let _trim = if job.is_oversized() {
            self.trims.clone().acquire_owned().await.ok()
        } else {
            None
        };
        let directory = match tempfile::tempdir() {
            Ok(directory) => directory,
            Err(error) => {
                warning!("Couldn't create a temporary folder for an attachment ({error}).");
                self.skips.failed.fetch_add(1, Ordering::Relaxed);
                return;
            }
        };

        let deadline = Instant::now() + JOB_TIMEOUT;
        let prepared = match trim::prepare_upload(
            &job,
            directory.path(),
            &self.fetcher,
            &self.worker,
            deadline,
        )
        .await
        {
            Ok(prepared) => prepared,
            Err(skip) => {
                if job.is_oversized() {
                    info!(
                        "Didn't buffer a {} attachment in guild {} over its {} limit: {}.",
                        log::bytes(job.size as i64),
                        job.guild_id,
                        log::bytes(job.max_bytes as i64),
                        skip.reason()
                    );
                } else {
                    self.skips.failed.fetch_add(1, Ordering::Relaxed);
                }

                return;
            }
        };

        let key = repaint_service::storage::buffer_key(&job.guild_id, &job.attachment_id);

        if let Err(error) = self
            .r2
            .put_file(&key, &prepared.path, prepared.content_type, &prepared.meta)
            .await
        {
            warning!(
                "Couldn't upload an attachment in guild {} to R2: {error}.",
                job.guild_id
            );
            self.skips.failed.fetch_add(1, Ordering::Relaxed);
            return;
        }

        if job.is_oversized() {
            let size = std::fs::metadata(&prepared.path).map_or(0, |metadata| metadata.len());
            info!(
                "Buffered a {} attachment in guild {} cut down to {} to fit its {} limit.",
                log::bytes(job.size as i64),
                job.guild_id,
                log::bytes(size as i64),
                log::bytes(job.max_bytes as i64)
            );
        }
    }

    /// Logs how many attachments were skipped, once a minute, when any were.
    pub async fn report_skips(self: Arc<Self>, mut stopping: watch::Receiver<bool>) {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(SKIP_REPORT_INTERVAL) => {}
                _ = stopping.changed() => return,
            }

            self.queue.forget_old_trims(Instant::now());

            let take = |counter: &AtomicU64| counter.swap(0, Ordering::Relaxed);
            let parts: Vec<String> = [
                (
                    take(&DROPPED),
                    "messages dropped because the intake was full",
                ),
                (take(&self.skips.queue_full), "because the queue was full"),
                (
                    take(&self.skips.guild_full),
                    "because their server had too many waiting",
                ),
                (
                    take(&self.skips.trim_limit),
                    "because their server trimmed too many recently",
                ),
                (
                    take(&self.skips.too_large_for_disk),
                    "because they needed more disk than the budget",
                ),
                (
                    take(&self.skips.failed),
                    "because downloading or uploading failed",
                ),
            ]
            .into_iter()
            .filter(|(count, _)| *count > 0)
            .map(|(count, reason)| format!("{} {reason}", log::count(count)))
            .collect();

            if !parts.is_empty() {
                warning!(
                    "Skipped attachments in the last minute: {}.",
                    parts.join("; ")
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(guild: &str, size: u64) -> Job {
        Job {
            guild_id: guild.into(),
            attachment_id: "1".into(),
            url: "https://cdn.discordapp.com/a".into(),
            size,
            max_bytes: 1_000,
        }
    }

    #[test]
    fn missing_settings_default_free() {
        assert_eq!(parse_settings(None), (true, FREE_MAX_BYTES));
    }

    #[test]
    fn reads_published_settings() {
        let published = rmp_serde::to_vec(&(false, 262_144_000u64)).unwrap();

        assert_eq!(parse_settings(Some(&published)), (false, 262_144_000));
        assert_eq!(parse_settings(Some(b"garbage")), (true, FREE_MAX_BYTES));
    }

    #[test]
    fn per_guild_cap() {
        let queue = Queue::new(1_000);
        let now = Instant::now();

        for _ in 0..MAX_QUEUED_PER_GUILD {
            queue.push(job("a", 10), now).unwrap();
        }

        assert_eq!(queue.push(job("a", 10), now), Err(Refused::GuildQueueFull));
        assert_eq!(queue.push(job("b", 10), now), Ok(()));
    }

    #[test]
    fn global_cap() {
        let queue = Queue::new(2);
        let now = Instant::now();

        queue.push(job("a", 10), now).unwrap();
        queue.push(job("b", 10), now).unwrap();

        assert_eq!(queue.push(job("c", 10), now), Err(Refused::QueueFull));
    }

    #[test]
    fn trim_window() {
        let queue = Queue::new(1_000);
        let now = Instant::now();

        for _ in 0..MAX_TRIMS_PER_WINDOW {
            queue.push(job("a", 5_000), now).unwrap();
            queue.try_pop();
        }

        assert_eq!(queue.push(job("a", 5_000), now), Err(Refused::TrimLimit));

        // Small attachments aren't trims, so they still go through.
        assert_eq!(queue.push(job("a", 10), now), Ok(()));

        // Once the window passes, trims are allowed again.
        assert_eq!(queue.push(job("a", 5_000), now + TRIM_WINDOW), Ok(()));
    }

    #[test]
    fn other_guilds_not_starved() {
        let queue = Queue::new(1_000);
        let now = Instant::now();

        for _ in 0..MAX_QUEUED_PER_GUILD {
            queue.push(job("flood", 5), now).unwrap();
        }

        queue.push(job("quiet", 5), now).unwrap();

        let first_two: Vec<String> = (0..2).map(|_| queue.try_pop().unwrap().guild_id).collect();

        assert!(first_two.contains(&"quiet".to_owned()), "{first_two:?}");
    }

    #[tokio::test]
    async fn pop_waits_for_a_push() {
        let queue = Arc::new(Queue::new(10));
        let waiting = tokio::spawn({
            let queue = queue.clone();
            async move { queue.pop().await.guild_id }
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        queue.push(job("a", 5), Instant::now()).unwrap();

        assert_eq!(waiting.await.unwrap(), "a");
    }

    #[tokio::test]
    async fn disk_budget_blocks_then_releases() {
        let disk = DiskBudget::new(10 * 1024);
        let first = disk.reserve(8 * 1024).await.unwrap();

        let blocked = tokio::time::timeout(Duration::from_millis(50), disk.reserve(4 * 1024)).await;
        assert!(blocked.is_err());

        drop(first);

        assert!(disk.reserve(4 * 1024).await.is_some());
        assert!(disk.reserve(11 * 1024).await.is_none());
    }
}
