//! Everything about stored messages. Nothing else reads or changes them.

pub mod requests;
mod store;

use std::{
    borrow::Cow,
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};

use redis::aio::ConnectionManager;
use repaint_service::{
    Address, environment, error, info, listen,
    log::{self, Outage},
    protocol::messages::{CleanupResult, FORWARD_REFERENCE, message_text},
    stream::{StreamId, read_between, read_ends, stream_key},
    warning,
};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::{JoinHandle, block_in_place},
    time::{self, Instant},
};

pub use requests::Context;
use store::{CLEANUP_CHUNK_SIZE, EXPIRY_CHUNK_SIZE, Stats, Store};

/// The settings for stored messages, read from the environment.
pub struct Settings {
    pub directory: PathBuf,
    pub options: Options,
}

impl Settings {
    pub fn read() -> Result<Self, String> {
        let number = environment::number;

        Ok(Self {
            directory: environment::text("MESSAGES_DIRECTORY")
                .unwrap_or_else(|| "data/messages".to_owned())
                .into(),
            options: Options {
                batch_size: number("MESSAGES_BATCH_SIZE", 5_000, 1, 5_000)? as usize,
                capacity: number("MESSAGES_QUEUE_CAPACITY", 16_384, 1, 1_000_000)? as usize,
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
    let mut saves = Vec::new();
    let mut shards = Vec::new();
    let mut requests = Vec::new();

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

// One shard's queue: what happens to messages is saved in the order Discord sent it, and each
// request from the core takes its place in the same queue. So when the core asks about a message
// it just heard of, that message has always been saved.
//
// The queue lives in memory, but everything in it is in the shard's Redis stream too. When the
// disk fails or the queue is full, saving goes on from the stream later.

/// How long a shard waits before trying again after the disk or Redis fails.
const RETRY_DELAY: Duration = Duration::from_secs(1);

/// How long reading from the stream may take.
const READ_TIMEOUT: Duration = Duration::from_secs(30);

/// How often a shard that's catching up says how far it is.
const CATCH_UP_REPORT: Duration = Duration::from_secs(30);

type Work = Box<dyn FnOnce(&mut Store) + Send>;

/// What waits in a shard's queue.
enum Job {
    /// Something that happened to messages, and the stream entry that holds it.
    Save {
        /// The last entry queued before this one. When it wasn't saved, some are missing here.
        previous: StreamId,
        id: StreamId,
        event: Option<MessageEvent>,
    },
    Run {
        received: Instant,
        work: Work,
    },
}

/// Why a request wasn't answered.
#[derive(Debug, PartialEq, Eq)]
pub enum RequestError {
    /// The shard's queue is full.
    Overloaded,
    Failed(String),
}

/// Queues requests for a shard's messages.
#[derive(Clone)]
pub struct Requests {
    jobs: mpsc::Sender<Job>,
}

impl Requests {
    /// Whether the queue is more than half full.
    #[cfg(test)]
    pub fn is_busy(&self) -> bool {
        self.jobs.capacity() < self.jobs.max_capacity() / 2
    }

    /// Queues a request before returning, so requests made one after another run in that order.
    ///
    /// # Returns
    ///
    /// A future that waits for the answer.
    pub fn run<Answer, Asked>(
        &self,
        work: Asked,
    ) -> impl Future<Output = Result<Answer, RequestError>> + Send + use<Answer, Asked>
    where
        Answer: Send + 'static,
        Asked: FnOnce(&mut Store) -> Result<Answer, String> + Send + 'static,
    {
        let (job, answer) = request(work);
        let queued = self.jobs.try_send(job);

        async move {
            match queued {
                Err(mpsc::error::TrySendError::Full(_)) => Err(RequestError::Overloaded),
                _ => receive(answer).await,
            }
        }
    }

    /// Queues part of a longer job once there's room. Doing one part at a time lets everything
    /// else that's waiting go in between.
    pub async fn run_part<Answer: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Store) -> Result<Answer, String> + Send + 'static,
    ) -> Result<Answer, RequestError> {
        let (job, answer) = request(work);
        let _ = self.jobs.send(job).await;

        receive(answer).await
    }
}

fn request<Answer: Send + 'static>(
    work: impl FnOnce(&mut Store) -> Result<Answer, String> + Send + 'static,
) -> (Job, oneshot::Receiver<Result<Answer, String>>) {
    let (sender, receiver) = oneshot::channel();
    let job = Job::Run {
        received: Instant::now(),
        work: Box::new(move |store| {
            let _ = sender.send(work(store));
        }),
    };

    (job, receiver)
}

async fn receive<Answer>(
    answer: oneshot::Receiver<Result<Answer, String>>,
) -> Result<Answer, RequestError> {
    match answer.await {
        Ok(answer) => answer.map_err(RequestError::Failed),
        Err(_) => Err(RequestError::Failed(
            "The shard's queue stopped.".to_owned(),
        )),
    }
}

/// Queues what Discord sends, in stream order.
pub struct Saves {
    jobs: mpsc::Sender<Job>,
    previous: StreamId,
    /// The newest entry that didn't fit in the queue.
    missed: watch::Sender<StreamId>,
}

impl Saves {
    /// Has everything up to an entry read from the stream, when what's in it isn't known here.
    pub fn miss(&mut self, id: StreamId) {
        if id > self.previous {
            self.previous = id;
            self.missed.send_replace(id);
        }
    }

    /// Queues what a stream entry changes. An entry that changes nothing can be left out, but one
    /// has to come now and then, so the saved position keeps up when nobody writes anything.
    pub fn push(&mut self, id: StreamId, event: Option<MessageEvent>) {
        let previous = self.previous;
        self.previous = id;

        // It's in the stream already, so a full queue only means reading it from there later.
        if self
            .jobs
            .try_send(Job::Save {
                previous,
                id,
                event,
            })
            .is_err()
        {
            self.missed.send_replace(id);
        }
    }
}

/// How a shard's queue works.
#[derive(Clone)]
pub struct Options {
    /// The most stream entries saved at once.
    pub batch_size: usize,
    /// How many jobs may wait.
    pub capacity: usize,
    /// How long requests wait for a shard that's catching up.
    pub patience: Duration,
}

/// Saves a shard's messages and answers requests about them.
pub struct Shard {
    pub id: u32,
    store: Store,
    redis: ConnectionManager,
    key: String,
    pub options: Options,
    stats: Arc<Stats>,
    jobs: mpsc::Receiver<Job>,
    missed: watch::Receiver<StreamId>,

    /// The last stream entry the saved messages cover.
    position: StreamId,
    /// The newest entry known to be in the stream.
    head: StreamId,
    /// Requests that wait until everything up to the head is saved.
    waiting: VecDeque<(Instant, Work)>,
    outage: Outage,
}

/// Work a shard is catching up on.
struct CatchUp {
    started: Instant,
    reported: Instant,
    entries: u64,
    /// How much time the entries span that left the stream before they were saved.
    lost: Duration,
    warned: Option<Instant>,
}

impl Shard {
    /// Makes a shard's queue.
    ///
    /// # Arguments
    ///
    /// * `position` - The last entry the stored messages cover.
    /// * `head` - The newest entry in the shard's stream. Whatever isn't saved up to it is read
    ///   from the stream first.
    pub fn new(
        id: u32,
        store: Store,
        (redis, key): (ConnectionManager, String),
        (position, head): (StreamId, StreamId),
        options: Options,
        stats: Arc<Stats>,
    ) -> (Self, Saves, Requests) {
        let (sender, jobs) = mpsc::channel(options.capacity);
        let (missed_sender, missed) = watch::channel(StreamId::default());
        let shard = Self {
            id,
            store,
            redis,
            key,
            options,
            stats,
            jobs,
            missed,
            position,
            head,
            waiting: VecDeque::new(),
            outage: Outage::default(),
        };

        let saves = Saves {
            jobs: sender.clone(),
            previous: head,
            missed: missed_sender,
        };

        (shard, saves, Requests { jobs: sender })
    }

    /// Runs until nothing more comes from Discord and the queue is empty.
    pub async fn run(mut self) {
        let mut jobs = Vec::new();
        loop {
            if !self.catch_up().await {
                return;
            }

            tokio::select! {
                biased;
                received = self.jobs.recv_many(&mut jobs, self.options.batch_size) => {
                    if received == 0 {
                        return;
                    }
                }
                missed = self.missed.changed() => match missed {
                    Ok(()) => continue,
                    Err(_) => return,
                }
            }

            // Requests queued after something was missed have to wait for it.
            self.head = self.head.max(*self.missed.borrow());
            self.work_through(&mut jobs);
        }
    }

    /// Does the jobs in order, saving as many at once as come one after another.
    fn work_through(&mut self, jobs: &mut Vec<Job>) {
        let mut events = Vec::new();
        let mut last = self.position;

        for job in jobs.drain(..) {
            match job {
                Job::Save {
                    previous,
                    id,
                    event,
                } => {
                    self.head = self.head.max(id);
                    if id <= last {
                        continue;
                    }

                    // Something before it wasn't saved, so this has to wait for that.
                    if previous > last {
                        continue;
                    }

                    last = id;
                    events.extend(event);
                }
                Job::Run { received, work } => {
                    if last > self.position {
                        self.save(&std::mem::take(&mut events), last);
                        last = self.position;
                    }

                    if self.position < self.head {
                        self.waiting.push_back((received, work));
                    } else {
                        self.answer(work);
                    }
                }
            }
        }

        if last > self.position {
            self.save(&events, last);
        }
    }

    /// Saves a batch, and moves the position past it when that works.
    fn save(&mut self, events: &[MessageEvent], last: StreamId) -> bool {
        // SQLite waits for the disk, so the runtime moves its other tasks elsewhere meanwhile.
        match block_in_place(|| self.store.apply_batch(events, last)) {
            Ok(count) => {
                let deletions: usize = events
                    .iter()
                    .map(|event| match event {
                        MessageEvent::Deleted { message_ids, .. } => message_ids.len(),
                        MessageEvent::Created(_) => 0,
                    })
                    .sum();

                self.position = last;
                self.report_recovery();
                Stats::add(&self.stats.discord_messages, count as u64);
                Stats::add(&self.stats.deletions, deletions as u64);

                true
            }
            Err(error) => {
                self.report_failure(&error);
                false
            }
        }
    }

    fn answer(&mut self, work: Work) {
        block_in_place(|| work(&mut self.store));
    }

    /// Saves what's missing from the stream, when something is. Requests wait for it, but only
    /// for so long.
    ///
    /// # Returns
    ///
    /// False when there's nothing left to do and never will be.
    async fn catch_up(&mut self) -> bool {
        let mut progress = CatchUp {
            started: Instant::now(),
            reported: Instant::now(),
            entries: 0,
            lost: Duration::ZERO,
            warned: None,
        };

        let mut is_open = true;

        loop {
            self.head = self.head.max(*self.missed.borrow_and_update());
            if self.position >= self.head {
                break;
            }

            let is_working = self.catch_up_once(&mut progress).await;
            let is_due = |warned: Instant| warned.elapsed() >= CATCH_UP_REPORT;
            if progress.warned.is_none_or(is_due) {
                self.report_lost(&mut progress);
            }

            // Everything Discord sent meanwhile is in the stream, so only requests are kept.
            loop {
                match self.jobs.try_recv() {
                    Ok(Job::Save { id, .. }) => self.head = self.head.max(id),
                    Ok(Job::Run { received, work }) => {
                        Stats::add(&self.stats.waits, 1);
                        self.waiting.push_back((received, work));
                    }
                    Err(mpsc::error::TryRecvError::Empty) => break,
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        is_open = false;
                        break;
                    }
                }
            }

            while let Some((received, _)) = self.waiting.front()
                && received.elapsed() >= self.options.patience
                && self.position < self.head
            {
                Stats::add(&self.stats.timeouts, 1);
                if let Some((_, work)) = self.waiting.pop_front() {
                    self.answer(work);
                }
            }

            if !is_working {
                if !is_open || self.missed.has_changed().is_err() {
                    // Stopping: the rest is still in the stream.
                    self.report_lost(&mut progress);
                    return false;
                }
                time::sleep(RETRY_DELAY.min(self.options.patience.max(Duration::from_millis(50))))
                    .await;
            }
        }

        self.report_lost(&mut progress);

        while let Some((_, work)) = self.waiting.pop_front() {
            self.answer(work);
        }

        if progress.entries > 0 {
            info!(
                "Shard {} caught up on {} in {}.",
                self.id,
                log::plural(progress.entries, "stream entry", "stream entries"),
                log::duration(progress.started.elapsed())
            );
        }

        true
    }

    /// Saves the next batch from the stream.
    async fn catch_up_once(&mut self, progress: &mut CatchUp) -> bool {
        let read = time::timeout(
            READ_TIMEOUT,
            read_between(
                &mut self.redis,
                &self.key,
                // The last saved entry comes along, since without it some after it may be gone too.
                (self.position.previous(), self.head),
                self.options.batch_size + 1,
            ),
        )
        .await;

        let mut entries = match read {
            Ok(Ok(entries)) => entries,
            Ok(Err(error)) => {
                self.report_failure(&error);
                return false;
            }
            Err(_) => {
                self.report_failure("reading the stream took too long");
                return false;
            }
        };

        let first = entries.first().map_or(self.head, |(id, _)| *id);
        let lost = lost_between(self.position, first);

        if first == self.position {
            entries.remove(0);
        }

        // Nothing left up to the head means the stream was trimmed or emptied past it.
        let last = entries.last().map_or(self.head, |(id, _)| *id);
        let count = entries.len() as u64;
        let events: Vec<_> = entries
            .into_iter()
            .filter_map(|(id, data)| self.read_event(id, data))
            .collect();
        if !self.save(&events, last) {
            return false;
        }

        // Counted once saved, so trying again doesn't count it twice.
        progress.lost += lost;
        progress.entries += count;

        if progress.reported.elapsed() >= CATCH_UP_REPORT {
            progress.reported = Instant::now();
            info!(
                "Shard {} is still catching up: {} saved so far.",
                self.id,
                log::plural(progress.entries, "stream entry", "stream entries")
            );
        }

        true
    }

    fn read_event(&self, id: StreamId, data: Option<String>) -> Option<MessageEvent> {
        let parsed = data
            .ok_or_else(|| "it has no data field".to_owned())
            .and_then(|data| parse_entry(&data));

        parsed.unwrap_or_else(|problem| {
            if Stats::add(&self.stats.invalid_entries, 1) < log::LINES_PER_INTERVAL {
                warning!("Skipped shard {}'s stream entry {id}: {problem}.", self.id);
            }
            None
        })
    }

    /// Warns about what's gone for good since the last warning.
    fn report_lost(&self, progress: &mut CatchUp) {
        if progress.lost.is_zero() {
            return;
        }

        warning!(
            "Shard {} fell too far behind: up to {} of messages and deletions left the stream before they were saved, so they're missing from stored messages.",
            self.id,
            log::duration(progress.lost)
        );
        progress.lost = Duration::ZERO;
        progress.warned = Some(Instant::now());
    }

    fn report_failure(&mut self, problem: &str) {
        if let Some(progress) = self.outage.fail() {
            error!(
                "Shard {} can't save messages ({problem}); {progress}. Nothing is lost while the stream still holds them.",
                self.id
            );
        }
    }

    fn report_recovery(&mut self) {
        if let Some(lasted) = self.outage.recover() {
            info!(
                "Shard {} is saving messages again after {}.",
                self.id,
                log::duration(lasted)
            );
        }
    }
}

/// How much time may be missing from the stream between the last saved entry and the first one
/// that's still there. It's none when the last saved one is there too, since the oldest go first.
fn lost_between(saved: StreamId, first: StreamId) -> Duration {
    // A new file has nothing saved, so nothing can be missing after it.
    if first == saved || saved == StreamId::default() {
        return Duration::ZERO;
    }
    let gap = first.milliseconds.saturating_sub(saved.milliseconds);
    Duration::from_millis(gap.max(1))
}

// Finds what changes stored messages in what Discord sends.
//
// Only message creations and deletions matter here, so other events are recognized by their type
// without parsing their payload.

/// Discord's epoch, the start of snowflake timestamps, in milliseconds since the Unix epoch.
const DISCORD_EPOCH: u64 = 1_420_070_400_000;

/// A message to store, from the gateway or from the bot.
#[derive(Clone, Debug, PartialEq)]
pub struct NewMessage {
    pub id: i64,
    pub guild_id: i64,
    pub author_id: i64,
    pub channel_id: i64,
    pub sticker_id: Option<i64>,
    pub reference_id: Option<i64>,
    /// The attachment URLs, as a JSON array.
    pub attachment_urls: String,
    /// The embeds, as a JSON array.
    pub embeds: String,
    /// The components, as a JSON array.
    pub components: String,
    pub content: Option<String>,
    pub deleted: bool,
    /// 1 when the embeds and components are Discord's raw JSON, 0 when they're discord-core's.
    pub format: u8,
    /// Whether a bot or a webhook sent it.
    pub author_bot: bool,
}

/// A change to the store described by one dispatch.
#[derive(Debug, PartialEq)]
pub enum MessageEvent {
    /// A message was sent in a guild.
    Created(NewMessage),

    /// Messages in a guild were deleted.
    Deleted {
        guild_id: i64,
        message_ids: Vec<i64>,
    },
}

/// The envelope the relay writes for every dispatch.
#[derive(Deserialize)]
struct Frame<'a> {
    kind: Cow<'a, str>,
    #[serde(borrow)]
    packet: Packet<'a>,
}

/// A Discord gateway packet.
#[derive(Deserialize)]
struct Packet<'a> {
    t: Option<Cow<'a, str>>,
    #[serde(borrow)]
    d: Option<&'a RawValue>,
}

/// The parts of a `MESSAGE_CREATE` payload the store keeps.
#[derive(Deserialize)]
struct MessagePayload<'a> {
    id: Snowflake,
    channel_id: Snowflake,
    guild_id: Option<Snowflake>,
    author: Author,
    #[serde(default)]
    webhook_id: Option<Snowflake>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    attachments: Vec<Attachment>,
    #[serde(borrow, default)]
    embeds: Option<&'a RawValue>,
    #[serde(borrow, default)]
    components: Option<&'a RawValue>,
    #[serde(default)]
    sticker_items: Option<Vec<StickerItem>>,
    #[serde(default)]
    message_reference: Option<MessageReference>,
    /// The messages it forwards. Discord keeps a forward's text and files here and leaves the
    /// message itself empty.
    #[serde(default)]
    message_snapshots: Option<Vec<Snapshot>>,
}

#[derive(Deserialize)]
struct Snapshot {
    // An entry in a shape not seen before loses only its own text and files, never the message.
    #[serde(default)]
    message: SnapshotMessage,
}

/// The parts of a forwarded message the store keeps.
#[derive(Default, Deserialize)]
struct SnapshotMessage {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
struct Author {
    id: Snowflake,
    #[serde(default)]
    bot: bool,
}

#[derive(Deserialize)]
struct Attachment {
    url: String,
}

#[derive(Deserialize)]
struct StickerItem {
    id: Snowflake,
}

#[derive(Deserialize)]
struct MessageReference {
    #[serde(rename = "type", default)]
    kind: Option<u8>,
    #[serde(default)]
    message_id: Option<Snowflake>,
}

/// A `MESSAGE_DELETE` payload.
#[derive(Deserialize)]
struct DeletePayload {
    id: Snowflake,
    guild_id: Option<Snowflake>,
}

/// A `MESSAGE_DELETE_BULK` payload.
#[derive(Deserialize)]
struct DeleteBulkPayload {
    ids: Vec<Snowflake>,
    guild_id: Option<Snowflake>,
}

/// A Discord ID, sent as a string and stored as a signed integer.
struct Snowflake(i64);

impl<'de> Deserialize<'de> for Snowflake {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Cow::<str>::deserialize(deserializer)?;

        parse_snowflake(&value)
            .map(Snowflake)
            .ok_or_else(|| serde::de::Error::custom(format!("invalid snowflake {value:?}")))
    }
}

/// Parses a Discord ID that fits a signed integer, as every snowflake does.
pub fn parse_snowflake(value: &str) -> Option<i64> {
    value.parse::<i64>().ok().filter(|id| *id > 0)
}

/// Gets when a message was sent from its ID, in milliseconds since the Unix epoch.
pub fn created_at(id: i64) -> i64 {
    ((id as u64 >> 22) + DISCORD_EPOCH) as i64
}

/// Reads a stream entry, as `relay` wrote it.
///
/// # Errors
///
/// Returns an error when it isn't an event `relay` could have written, or a message lacks a field
/// that's stored.
pub fn parse_entry(data: &str) -> Result<Option<MessageEvent>, String> {
    let frame: Frame = serde_json::from_str(data).map_err(|error| error.to_string())?;
    if frame.kind != "dispatch" {
        return Ok(None);
    }

    match (frame.packet.t, frame.packet.d) {
        (Some(kind), Some(payload)) => parse_event(&kind, payload.get()),
        _ => Ok(None),
    }
}

/// Reads one of Discord's events, or returns none when it doesn't change stored messages.
///
/// # Errors
///
/// Returns an error when a message lacks a field that's stored.
pub fn parse_event(kind: &str, payload: &str) -> Result<Option<MessageEvent>, String> {
    match kind {
        "MESSAGE_CREATE" => {
            parse_message(payload).map(|message| message.map(MessageEvent::Created))
        }
        "MESSAGE_DELETE" => {
            let deleted: DeletePayload =
                serde_json::from_str(payload).map_err(|error| error.to_string())?;

            Ok(deleted.guild_id.map(|guild_id| MessageEvent::Deleted {
                guild_id: guild_id.0,
                message_ids: vec![deleted.id.0],
            }))
        }
        "MESSAGE_DELETE_BULK" => {
            let deleted: DeleteBulkPayload =
                serde_json::from_str(payload).map_err(|error| error.to_string())?;

            Ok(deleted.guild_id.map(|guild_id| MessageEvent::Deleted {
                guild_id: guild_id.0,
                message_ids: deleted.ids.into_iter().map(|id| id.0).collect(),
            }))
        }
        _ => Ok(None),
    }
}

/// Reads a `MESSAGE_CREATE` payload, or returns None for a message sent outside a guild.
fn parse_message(payload: &str) -> Result<Option<NewMessage>, String> {
    let message: MessagePayload =
        serde_json::from_str(payload).map_err(|error| error.to_string())?;
    let Some(guild_id) = message.guild_id else {
        return Ok(None);
    };

    let snapshots = message.message_snapshots.unwrap_or_default();
    let urls: Vec<&str> = message
        .attachments
        .iter()
        .chain(
            snapshots
                .iter()
                .flat_map(|snapshot| &snapshot.message.attachments),
        )
        .map(|attachment| attachment.url.as_str())
        .collect();

    let attachment_urls = serde_json::to_string(&urls).map_err(|error| error.to_string())?;

    Ok(Some(NewMessage {
        id: message.id.0,
        guild_id: guild_id.0,
        author_id: message.author.id.0,
        channel_id: message.channel_id.0,
        sticker_id: message
            .sticker_items
            .and_then(|stickers| stickers.into_iter().next())
            .map(|sticker| sticker.id.0),
        // A forward also points at a message, possibly in another server, which it doesn't
        // reply to.
        reference_id: message
            .message_reference
            .filter(|reference| reference.kind != Some(FORWARD_REFERENCE))
            .and_then(|reference| reference.message_id)
            .map(|id| id.0),
        attachment_urls,
        embeds: json_array(message.embeds),
        components: json_array(message.components),
        content: message_text(
            message.content.as_deref(),
            snapshots
                .iter()
                .filter_map(|snapshot| snapshot.message.content.as_deref()),
        ),
        deleted: false,
        format: 1,
        author_bot: message.author.bot || message.webhook_id.is_some(),
    }))
}

/// Keeps a raw JSON array as sent, or an empty array when it's absent or null.
fn json_array(value: Option<&RawValue>) -> String {
    match value.map(RawValue::get) {
        Some(raw) if raw.trim_start().starts_with('[') => raw.to_owned(),
        _ => "[]".to_owned(),
    }
}

// Removes messages: ones past their server's age limit, and a server's oldest ones when its
// storage fills up. The core decides when, since the rules are in its database.
//
// Each takes its turn in the shard's queue a little at a time, so lookups never wait long.

/// Messages sent up to a time that are removed, except in some servers.
pub struct Expiry {
    pub created_before: i64,
    pub except_guild_ids: Arc<[i64]>,
}

/// Removes expired messages from every shard.
///
/// # Returns
///
/// How many were removed.
pub async fn delete_expired(
    shards: &[Requests],
    passes: &[Expiry],
    directory: &Path,
) -> Result<usize, RequestError> {
    let mut removed = 0;

    for shard in shards {
        for pass in passes {
            loop {
                let before = pass.created_before;
                let except = Arc::clone(&pass.except_guild_ids);
                let chunk = shard
                    .run_part(move |store| store.delete_expired_chunk(before, &except))
                    .await?;

                removed += chunk;

                if chunk < EXPIRY_CHUNK_SIZE {
                    break;
                }
            }
        }
    }

    if let Some(oldest) = passes.iter().map(|pass| pass.created_before).min() {
        remove_stale_layouts(directory, shards.len(), oldest);
    }

    Ok(removed)
}

/// Removes a server's oldest messages until it stores at most `target_bytes`: first ones sent up
/// to `created_before`, then newer ones when that's allowed.
pub async fn free_storage(
    shard: &Requests,
    guild_id: i64,
    target_bytes: i64,
    created_before: Option<i64>,
    should_bypass_overflow: bool,
) -> Result<CleanupResult, RequestError> {
    let mut cutoffs = vec![created_before.unwrap_or(i64::MAX)];
    if created_before.is_some() && should_bypass_overflow {
        cutoffs.push(i64::MAX);
    }

    let stored = move || shard.run_part(move |store| Ok(store.usage(guild_id)?.bytes));
    let start_bytes = stored().await?;
    let mut bytes = start_bytes;
    let mut deleted_count = 0;

    for cutoff in cutoffs {
        while bytes > target_bytes {
            let chunk = shard
                .run_part(move |store| store.delete_oldest_chunk(guild_id, cutoff))
                .await?;

            deleted_count += chunk;
            bytes = stored().await?;

            if chunk < CLEANUP_CHUNK_SIZE {
                break;
            }
        }
    }

    Ok(CleanupResult {
        deleted_count,
        freed_bytes: (start_bytes - bytes).max(0),
        remaining_bytes: bytes,
        is_target_reached: bytes <= target_bytes,
    })
}

/// Removes the folders of earlier shard counts once none of their files were written to within
/// the retention period. A process still running an old count keeps its files fresh.
fn remove_stale_layouts(directory: &Path, shard_count: usize, created_before: i64) {
    let current = format!("shards-{shard_count}");
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };

    let cutoff = SystemTime::UNIX_EPOCH + Duration::from_millis(created_before.max(0) as u64);

    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_other_layout = entry.file_type().is_ok_and(|kind| kind.is_dir())
            && name != current
            && name.strip_prefix("shards-").is_some_and(|count| {
                !count.is_empty() && count.bytes().all(|byte| byte.is_ascii_digit())
            });

        if !is_other_layout {
            continue;
        }

        let Ok(files) = fs::read_dir(entry.path()) else {
            continue;
        };

        let is_stale = files.flatten().all(|file| {
            file.metadata()
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|modified| modified <= cutoff)
        });

        if !is_stale {
            continue;
        }

        match fs::remove_dir_all(entry.path()) {
            Ok(()) => info!(
                "Removed the {name} folder: it's from an earlier shard count and its messages have all expired."
            ),
            Err(error) => warning!("Couldn't remove the old {name} folder: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dispatch(kind: &str, payload: &str) -> String {
        format!(
            r#"{{"version":1,"kind":"dispatch","shardId":0,"epoch":"e","sequence":4,"packet":{{"op":0,"t":"{kind}","s":4,"d":{payload}}}}}"#
        )
    }

    #[test]
    fn notices_what_left_the_stream() {
        let id = |milliseconds| StreamId {
            milliseconds,
            sequence: 3,
        };
        assert_eq!(lost_between(id(5_000), id(5_000)), Duration::ZERO);
        assert_eq!(lost_between(StreamId::default(), id(5_000)), Duration::ZERO);
        assert_eq!(lost_between(id(5_000), id(9_000)), Duration::from_secs(4));
        let same_time = StreamId {
            sequence: 9,
            ..id(5_000)
        };
        assert!(!lost_between(id(5_000), same_time).is_zero());
    }

    #[test]
    fn parses_a_guild_message() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{
                "id":"1300000000000000001","channel_id":"200","guild_id":"100",
                "author":{"id":"300","username":"someone"},
                "content":"hello \"there\"",
                "attachments":[{"id":"1","url":"https://cdn/a.png"}],
                "embeds":[{"title":"t","color":255}],
                "components":[{"type":1,"components":[]}],
                "sticker_items":[{"id":"400","name":"s"},{"id":"401","name":"t"}],
                "message_reference":{"message_id":"500","channel_id":"200"},
                "mentions":[],"tts":false
            }"#,
        );

        let Some(MessageEvent::Created(message)) = parse_entry(&entry).unwrap() else {
            panic!("the message wasn't parsed");
        };

        assert_eq!(message.id, 1_300_000_000_000_000_001);
        assert_eq!(message.guild_id, 100);
        assert_eq!(message.author_id, 300);
        assert_eq!(message.channel_id, 200);
        assert_eq!(message.sticker_id, Some(400));
        assert_eq!(message.reference_id, Some(500));
        assert_eq!(message.content.as_deref(), Some("hello \"there\""));
        assert_eq!(message.attachment_urls, r#"["https://cdn/a.png"]"#);
        assert_eq!(message.embeds, r#"[{"title":"t","color":255}]"#);
        assert_eq!(message.components, r#"[{"type":1,"components":[]}]"#);
        assert_eq!(message.format, 1);
        assert!(!message.author_bot);
    }

    #[test]
    fn marks_bots_and_webhooks_as_bots() {
        for author in [
            r#""author":{"id":"3","bot":true}"#,
            r#""author":{"id":"3"},"webhook_id":"3""#,
        ] {
            let entry = dispatch(
                "MESSAGE_CREATE",
                &format!(
                    r#"{{"id":"10","channel_id":"2","guild_id":"1",{author},"content":"hi"}}"#
                ),
            );

            let Some(MessageEvent::Created(message)) = parse_entry(&entry).unwrap() else {
                panic!("the message wasn't parsed");
            };

            assert!(message.author_bot);
        }
    }

    #[test]
    fn stores_empty_content_as_null_and_missing_arrays_as_empty() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{"id":"10","channel_id":"2","guild_id":"1","author":{"id":"3"},"content":"","components":null}"#,
        );

        let Some(MessageEvent::Created(message)) = parse_entry(&entry).unwrap() else {
            panic!("the message wasn't parsed");
        };

        assert_eq!(message.content, None);
        assert_eq!(message.attachment_urls, "[]");
        assert_eq!(message.embeds, "[]");
        assert_eq!(message.components, "[]");
        assert_eq!(message.sticker_id, None);
        assert_eq!(message.reference_id, None);
    }

    #[test]
    fn ignores_direct_messages() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{"id":"10","channel_id":"2","author":{"id":"3"},"content":"hi"}"#,
        );

        assert_eq!(parse_entry(&entry).unwrap(), None);
    }

    #[test]
    fn parses_deletions() {
        let single = dispatch(
            "MESSAGE_DELETE",
            r#"{"id":"10","channel_id":"2","guild_id":"1"}"#,
        );
        let bulk = dispatch(
            "MESSAGE_DELETE_BULK",
            r#"{"ids":["10","11"],"channel_id":"2","guild_id":"1"}"#,
        );

        assert_eq!(
            parse_entry(&single).unwrap(),
            Some(MessageEvent::Deleted {
                guild_id: 1,
                message_ids: vec![10]
            })
        );
        assert_eq!(
            parse_entry(&bulk).unwrap(),
            Some(MessageEvent::Deleted {
                guild_id: 1,
                message_ids: vec![10, 11]
            })
        );
    }

    #[test]
    fn skips_other_dispatches_without_reading_them() {
        let entry = dispatch("GUILD_CREATE", r#"{"not":"a message"}"#);

        assert_eq!(parse_entry(&entry).unwrap(), None);
    }

    #[test]
    fn rejects_a_message_without_an_author() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{"id":"10","channel_id":"2","guild_id":"1"}"#,
        );

        assert!(parse_entry(&entry).is_err());
    }
}
