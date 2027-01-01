//! Discord's events, which the relay leaves in one Redis stream per shard. Each shard is read in
//! order: every event changes the cache, and then goes to what handles it.

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use futures_util::StreamExt;
use redis::{AsyncCommands, Client, aio::MultiplexedConnection};
use repaint_service::{
    environment, error, info,
    log::{self, Outage},
    stream::{self, StreamId, stream_key},
    warning,
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
    time::{self, Instant},
};
use uuid::Uuid;

use crate::lib::{
    cache::{Cache, Change, SavedShard},
    utils::lock,
};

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

// Follows one shard's stream. After a restart it goes on from what was saved, or else rebuilds
// what's known from the start of the shard's Discord session, which begins with every server.

/// The shape of what's saved. Raise it whenever a cached type changes, so an older save is
/// rebuilt rather than read with fields missing.
const FORMAT: u32 = 3;

/// The most entries read at once.
const BATCH: usize = 100;

const RETRY_DELAY: Duration = Duration::from_secs(1);

/// How often what's known is saved, and how long a save is kept.
const SAVE_EVERY: Duration = Duration::from_secs(5 * 60);
const KEEP_SAVED: Duration = Duration::from_secs(24 * 60 * 60);

/// How long the relay gets to start a new session, and how often to look.
const NEW_SESSION_TIMEOUT: Duration = Duration::from_secs(60);
const NEW_SESSION_POLL: Duration = Duration::from_millis(500);

/// A shard's keys in Redis.
struct Keys {
    stream: String,
    session: String,
    control: String,
    cache: String,
    reply: String,
}

/// The last event that was applied.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Position {
    epoch: String,
    sequence: u64,
    entry: StreamId,
}

/// Where the relay says a shard's current session starts.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    shard_count: u32,
    epoch: String,
    sequence: u64,
    stream_id: String,
}

/// An event with its place in its session.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame<'data> {
    epoch: &'data str,
    sequence: u64,
    /// The one published before it, when some in between were left out.
    previous: Option<u64>,
    #[serde(borrow)]
    packet: Packet<'data>,
}

#[derive(Deserialize)]
struct Packet<'data> {
    t: &'data str,
    #[serde(borrow)]
    d: &'data RawValue,
}

/// What's known about a shard's servers, and the last event in it.
#[derive(Deserialize, Serialize)]
struct Saved<Shard> {
    format: u32,
    shard_count: u32,
    epoch: String,
    sequence: u64,
    entry: String,
    shard: Shard,
}

/// Why reading stopped.
#[derive(Debug)]
enum Failure {
    /// Events are missing, so what's known can't be trusted.
    Gap(String),
    /// Trying again later may work.
    Unavailable(String),
}

impl From<String> for Failure {
    fn from(problem: String) -> Self {
        Self::Unavailable(problem)
    }
}

impl From<redis::RedisError> for Failure {
    fn from(error: redis::RedisError) -> Self {
        Self::Unavailable(error.to_string())
    }
}

/// Follows one shard's stream.
pub struct Reader {
    client: Client,
    keys: Keys,
    shard_id: u32,
    shard_count: u32,
    cache: Arc<Cache>,
    events: mpsc::Sender<Event>,
    /// None until it caught up with a session.
    position: Option<Position>,
    /// The position that was last saved.
    saved: Option<Position>,
    save_at: Instant,
}

impl Reader {
    pub fn new(
        client: Client,
        namespace: &str,
        (shard_id, shard_count): (u32, u32),
        cache: Arc<Cache>,
        events: mpsc::Sender<Event>,
    ) -> Self {
        let key = |suffix: &str| format!("{namespace}:{{shard:{shard_id}}}:{suffix}");

        Self {
            client,
            keys: Keys {
                stream: stream_key(namespace, shard_id),
                session: key("session"),
                control: key("control"),
                cache: key("cache"),
                reply: format!("{namespace}:reply:{}", Uuid::new_v4()),
            },
            shard_id,
            shard_count,
            cache,
            events,
            position: None,
            saved: None,
            save_at: Instant::now() + SAVE_EVERY,
        }
    }

    /// Reads until told to stop, and then saves what's known.
    pub async fn run(mut self, mut stopping: watch::Receiver<bool>) {
        let mut outage = Outage::new("trying again every second");

        loop {
            let failure = tokio::select! {
                Err(failure) = self.read(&mut outage) => failure,
                _ = stopping.wait_for(|is_stopping| *is_stopping) => break,
            };

            match failure {
                Failure::Gap(problem) => {
                    self.position = None;
                    warning!(
                        "Shard {} missed events ({problem}). Rebuilding what's known about its servers.",
                        self.shard_id
                    );
                }
                Failure::Unavailable(problem) => {
                    if let Some(progress) = outage.fail() {
                        warning!(
                            "Shard {}'s events can't be read ({problem}); {progress}.",
                            self.shard_id
                        );
                    }
                }
            }

            tokio::select! {
                () = time::sleep(RETRY_DELAY) => {}
                _ = stopping.wait_for(|is_stopping| *is_stopping) => break,
            }
        }

        match stream::connect(&self.client).await {
            Ok(mut redis) => self.save(&mut redis).await,
            Err(error) => warning!(
                "What's known about shard {}'s servers couldn't be saved ({error}). It's rebuilt on the next start.",
                self.shard_id
            ),
        }
    }

    /// Catches up, and then passes on events as they arrive.
    async fn read(&mut self, outage: &mut Outage) -> Result<Infallible, Failure> {
        let mut redis = stream::connect(&self.client).await?;
        let started = Instant::now();
        let caught_up = self.catch_up(&mut redis).await?;
        let counts = self.cache.counts();

        info!(
            "Shard {} is up to date after {}: {} read. Known in total: {}, {} and {}.",
            self.shard_id,
            log::duration(started.elapsed()),
            log::plural(caught_up, "event", "events"),
            log::plural(counts.guilds as u64, "server", "servers"),
            log::plural(counts.channels as u64, "channel", "channels"),
            log::plural(counts.members as u64, "member", "members"),
        );

        if let Some(lasted) = outage.recover() {
            info!(
                "Shard {}'s events arrive again after {}.",
                self.shard_id,
                log::duration(lasted)
            );
        }

        let ready = Event {
            kind: CAUGHT_UP.into(),
            data: RawValue::NULL.to_owned(),
            change: Change::None,
        };
        let _ = self.events.send(ready).await;

        loop {
            if Instant::now() >= self.save_at {
                self.save(&mut redis).await;
            }

            let after = self.entry()?;
            for (entry, data) in
                stream::read_new(&mut redis, &self.keys.stream, after, BATCH).await?
            {
                self.accept(entry, data, false).await?;
            }
        }
    }

    /// Applies what's in the stream so far.
    ///
    /// # Returns
    ///
    /// How many events that were.
    async fn catch_up(&mut self, redis: &mut MultiplexedConnection) -> Result<u64, Failure> {
        let session = self.session(redis).await?;

        // It only lost its connection, so these are handled like any other event.
        if self
            .position
            .as_ref()
            .is_some_and(|position| position.epoch == session.epoch)
        {
            match self.read_up_to_now(redis, &session, false).await {
                Err(Failure::Gap(_)) => self.position = None,
                result => return result,
            }
        }

        if self.restore(redis, &session).await? {
            match self.read_up_to_now(redis, &session, true).await {
                Err(Failure::Gap(_)) => info!(
                    "What was saved about shard {}'s servers is too old. Rebuilding it.",
                    self.shard_id
                ),
                result => return result,
            }
        }

        match self.rebuild(redis, &session).await {
            Err(Failure::Gap(_)) => {}
            result => return result,
        }

        info!(
            "Redis no longer has the start of shard {}'s session. Asking the relay for a new one.",
            self.shard_id
        );
        let session = self.new_session(redis, &session.epoch).await?;

        self.rebuild(redis, &session).await
    }

    /// Starts over with the event that a session began with, which every server follows.
    async fn rebuild(
        &mut self,
        redis: &mut MultiplexedConnection,
        session: &Session,
    ) -> Result<u64, Failure> {
        let start = StreamId::parse(&session.stream_id)
            .ok_or_else(|| "the relay's session record is invalid".to_owned())?;

        self.cache.forget_shard(self.shard_id, self.shard_count);
        self.position = Some(Position {
            epoch: session.epoch.clone(),
            sequence: session.sequence.saturating_sub(1),
            entry: start.previous(),
        });

        self.read_up_to_now(redis, session, true).await
    }

    /// Applies events up to the newest one there is right now.
    async fn read_up_to_now(
        &mut self,
        redis: &mut MultiplexedConnection,
        session: &Session,
        is_replay: bool,
    ) -> Result<u64, Failure> {
        let newest = stream::read_newest(redis, &self.keys.stream).await?;
        let Some((newest, Some(data))) = newest else {
            return Err(Failure::Unavailable("the stream is empty".to_owned()));
        };

        let frame = parse(&data)?;
        if frame.epoch != session.epoch {
            return Err(Failure::Unavailable(
                "the relay is starting a new session".to_owned(),
            ));
        }

        let mut count = 0;
        loop {
            let after = self.entry()?;
            let entries =
                stream::read_between(redis, &self.keys.stream, (after, newest), BATCH).await?;
            if entries.is_empty() {
                break;
            }

            for (entry, data) in entries {
                self.accept(entry, data, is_replay).await?;
                count += 1;
            }
        }

        // The entries after the position may have been removed before they were read.
        if self
            .position
            .as_ref()
            .is_none_or(|position| position.sequence < frame.sequence)
        {
            return Err(Failure::Gap("the stream was cut short".to_owned()));
        }

        Ok(count)
    }

    /// Applies an event and passes it on.
    ///
    /// # Arguments
    ///
    /// * `is_replay` - Whether it arrived while Repaint wasn't running, or was handled before. It
    ///   then only changes the cache.
    async fn accept(
        &mut self,
        entry: StreamId,
        data: Option<String>,
        is_replay: bool,
    ) -> Result<(), Failure> {
        let data = data.ok_or_else(|| Failure::Gap("an entry is empty".to_owned()))?;
        let frame = parse(&data)?;
        let position = self
            .position
            .as_mut()
            .ok_or_else(|| Failure::Gap("there's no position".to_owned()))?;

        if frame.epoch != position.epoch {
            return Err(Failure::Gap("Discord started a new session".to_owned()));
        }
        if frame.sequence <= position.sequence {
            position.entry = entry;
            return Ok(());
        }
        if frame.previous.unwrap_or(frame.sequence - 1) != position.sequence {
            return Err(Failure::Gap(format!(
                "event {} came after {}",
                frame.sequence, position.sequence
            )));
        }

        let Packet { t: kind, d: data } = frame.packet;
        let change = self.cache.apply(kind, data.get());
        position.sequence = frame.sequence;
        position.entry = entry;

        let change = match change {
            Ok(change) => change,
            // The error could quote what Discord sent, so only say where it is.
            Err(problem) => {
                error!(
                    "Shard {} skipped a {kind} event it couldn't read (column {}).",
                    self.shard_id,
                    problem.column()
                );
                return Ok(());
            }
        };

        if !is_replay {
            let event = Event {
                kind: kind.into(),
                data: data.to_owned(),
                change,
            };
            // It only fails once nothing handles events anymore, when shutting down.
            let _ = self.events.send(event).await;
        }

        Ok(())
    }

    /// Goes back to what was saved, if that's from this session.
    async fn restore(
        &mut self,
        redis: &mut MultiplexedConnection,
        session: &Session,
    ) -> Result<bool, Failure> {
        let raw: Option<Vec<u8>> = redis.get(&self.keys.cache).await?;
        let Some(raw) = raw else {
            return Ok(false);
        };
        let Ok(saved) = rmp_serde::from_slice::<Saved<SavedShard>>(&raw) else {
            return Ok(false);
        };
        let Some(entry) = StreamId::parse(&saved.entry) else {
            return Ok(false);
        };
        if saved.format != FORMAT
            || saved.shard_count != self.shard_count
            || saved.epoch != session.epoch
        {
            return Ok(false);
        }

        self.cache
            .restore(saved.shard, self.shard_id, self.shard_count);
        self.position = Some(Position {
            epoch: saved.epoch,
            sequence: saved.sequence,
            entry,
        });
        self.saved.clone_from(&self.position);

        Ok(true)
    }

    /// Saves what's known, unless nothing happened since the last time.
    async fn save(&mut self, redis: &mut MultiplexedConnection) {
        self.save_at = Instant::now() + SAVE_EVERY;
        let Some(position) = self.position.clone() else {
            return;
        };
        if self.saved.as_ref() == Some(&position) {
            return;
        }

        let saved = Saved {
            format: FORMAT,
            shard_count: self.shard_count,
            epoch: position.epoch.clone(),
            sequence: position.sequence,
            entry: position.entry.to_string(),
            shard: self.cache.capture(self.shard_id, self.shard_count),
        };

        let result = match rmp_serde::to_vec(&saved) {
            Ok(raw) => redis
                .set_ex::<_, _, ()>(&self.keys.cache, raw, KEEP_SAVED.as_secs())
                .await
                .map_err(|error| error.to_string()),
            Err(error) => Err(error.to_string()),
        };

        match result {
            Ok(()) => self.saved = Some(position),
            Err(problem) => warning!(
                "What's known about shard {}'s servers couldn't be saved ({problem}).",
                self.shard_id
            ),
        }
    }

    /// Reads where the shard's session starts.
    async fn session(&self, redis: &mut MultiplexedConnection) -> Result<Session, Failure> {
        let raw: Option<String> = redis.get(&self.keys.session).await?;
        let raw = raw.ok_or_else(|| "the relay hasn't started a session yet".to_owned())?;
        let session: Session = serde_json::from_str(&raw)
            .map_err(|_| "the relay's session record is invalid".to_owned())?;

        if session.shard_count != self.shard_count {
            return Err(Failure::Unavailable(format!(
                "SHARD_COUNT is {} here, but {} for the relay",
                self.shard_count, session.shard_count
            )));
        }

        Ok(session)
    }

    /// Has the relay start a new session. It ignores this when the old one is already gone.
    async fn new_session(
        &self,
        redis: &mut MultiplexedConnection,
        old: &str,
    ) -> Result<Session, Failure> {
        let request = serde_json::json!({
            "op": "reconnect",
            "shardId": self.shard_id,
            "epoch": old,
            "id": Uuid::new_v4().to_string(),
            "reply": self.keys.reply,
        });

        redis
            .publish::<_, _, ()>(&self.keys.control, request.to_string())
            .await?;

        let deadline = Instant::now() + NEW_SESSION_TIMEOUT;
        while Instant::now() < deadline {
            time::sleep(NEW_SESSION_POLL).await;
            let session = self.session(redis).await?;
            if session.epoch != old {
                return Ok(session);
            }
        }

        Err(Failure::Unavailable(
            "the relay didn't start a new session".to_owned(),
        ))
    }

    /// Gets the entry that was read last.
    fn entry(&self) -> Result<StreamId, Failure> {
        self.position
            .as_ref()
            .map(|position| position.entry)
            .ok_or_else(|| Failure::Gap("there's no position".to_owned()))
    }
}

fn parse(data: &str) -> Result<Frame<'_>, Failure> {
    serde_json::from_str(data).map_err(|_| Failure::Gap("an entry can't be read".to_owned()))
}

// Watches the relay's heartbeats, which say that it's alive and how long Discord takes to answer
// it. Events alone don't, since a quiet server has none.

/// How long a shard may be silent. The relay sends a heartbeat every 5 seconds.
const QUIET_AFTER: Duration = Duration::from_secs(20);

const CHECK_EVERY: Duration = Duration::from_secs(5);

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
        lock(&self.latencies)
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
