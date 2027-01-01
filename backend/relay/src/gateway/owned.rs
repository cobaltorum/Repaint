//! A shard's keys in Redis. Only the relay that owns the shard writes to them, and every write
//! checks that, so two relays can never mix their events in one stream.

use std::{collections::HashMap, sync::Arc, time::Duration};

use redis::aio::ConnectionManager;
use repaint_service::{
    error, info,
    log::{self, Outage},
    stream::{StreamId, stream_key},
    warning,
};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    time::{self, Instant},
};
use uuid::Uuid;

use super::{Disconnect, Recovery};
use crate::messages::{MessageEvent, Saves};

/// How long a shard stays owned after the owner last said so. A relay that crashed blocks the
/// next one for this long.
const LEASE: Duration = Duration::from_secs(15);

/// How often the owner says it's still there.
const RENEW_EVERY: Duration = Duration::from_secs(5);

/// How long a starting relay waits for another one to let go of a shard.
const TAKE_PATIENCE: Duration = Duration::from_secs(25);

/// How many dispatches a stream keeps, roughly.
const STREAM_LENGTH: u32 = 100_000;

/// How long the session record is kept after it was last renewed.
const SESSION_KEPT: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// Takes the shard when nobody has it, and notes who wrote last.
const TAKE: &str = "
if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 0 end
redis.call('HSET', KEYS[2], 'holder', ARGV[1])
return 1";

/// Renews the lease. One that ran out while Redis was away is taken again, as long as no other
/// relay had the shard in between.
const RENEW: &str = "
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
if not owner and redis.call('HGET', KEYS[2], 'holder') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
redis.call('PEXPIRE', KEYS[3], ARGV[3])
return 1";

const RELEASE: &str =
    "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end return 1";

/// Adds a dispatch to the stream, with how far the session is, so both always agree. Adding the
/// same one again does nothing, so it's safe to repeat when Redis' answer got lost.
const APPEND: &str = "
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 'lost' end
local saved = redis.call('HMGET', KEYS[3], 'epoch', 'sequence', 'entry')
if saved[1] == ARGV[2] then
  if tonumber(saved[2]) >= tonumber(ARGV[3]) then return 'had ' .. saved[3] end
  if saved[2] ~= ARGV[4] then return 'gap' end
elseif #ARGV == 6 then
  return 'gap'
end
local id = redis.call('XADD', KEYS[2], 'MAXLEN', '~', ARGV[5], '*', 'data', ARGV[6])
redis.call('HSET', KEYS[3], 'epoch', ARGV[2], 'sequence', ARGV[3], 'entry', id, unpack(ARGV, 7))
return id";

const PUBLISH: &str = "
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 'lost' end
redis.call('PUBLISH', ARGV[2], ARGV[3])
return 'ok'";

const STORE_SESSION: &str = "
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 'lost' end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 'ok'";

/// The names of a shard's keys and channels.
#[derive(Clone)]
pub struct Keys {
    pub stream: String,
    /// Where requests for the shard arrive.
    pub control: String,
    owner: String,
    events: String,
    session: String,
    resume: String,
}

/// Why something wasn't written.
#[derive(Debug, PartialEq, Eq)]
pub enum WriteError {
    /// Another relay owns the shard now.
    Lost,
    /// The dispatch doesn't follow the last one in the stream.
    Gap,
    /// Redis can't be reached or refused. Trying again may work.
    Failed(String),
}

/// A dispatch for the stream.
pub struct Dispatch {
    pub epoch: String,
    pub sequence: u64,
    /// The sequence published before this one.
    pub previous: u64,
    pub frame: String,
    /// Discord's session, when this dispatch starts one.
    pub session: Option<NewSession>,
}

/// What continuing a session with Discord takes.
#[derive(Clone)]
pub struct NewSession {
    pub id: String,
    pub url: String,
}

/// What became of a dispatch.
#[derive(Debug, PartialEq, Eq)]
pub enum Appended {
    Added(StreamId),
    /// It was in the stream already, whose newest entry this is.
    Had(StreamId),
}

/// A session a stopped relay left behind.
pub struct Resumed {
    pub epoch: String,
    pub sequence: u64,
    pub session_id: String,
    pub url: String,
}

/// The record the core starts from when it rebuilds what it knows about a shard.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionRecord {
    version: u8,
    shard_id: u32,
    shard_count: u32,
    epoch: String,
    sequence: u64,
    stream_id: String,
}

/// A shard this relay owns, or is about to.
#[derive(Clone)]
pub struct Owned {
    pub keys: Keys,
    shard_id: u32,
    redis: ConnectionManager,
    owner: String,
}

impl Owned {
    pub fn new(redis: ConnectionManager, namespace: &str, shard_id: u32) -> Self {
        let key = |name: &str| format!("{namespace}:{{shard:{shard_id}}}:{name}");

        Self {
            keys: Keys {
                stream: stream_key(namespace, shard_id),
                control: key("control"),
                owner: key("owner"),
                events: key("events"),
                session: key("session"),
                resume: key("resume"),
            },
            shard_id,
            redis,
            owner: Uuid::new_v4().to_string(),
        }
    }

    /// Becomes the shard's owner, waiting a while when another relay still is.
    ///
    /// # Errors
    ///
    /// Returns an error when the other relay doesn't let go, or Redis can't be reached.
    pub async fn take(&mut self) -> Result<(), String> {
        let started = Instant::now();
        let mut was_told = false;

        loop {
            let is_taken: bool = redis::cmd("EVAL")
                .arg(TAKE)
                .arg(2)
                .arg(&self.keys.owner)
                .arg(&self.keys.resume)
                .arg(&self.owner)
                .arg(LEASE.as_millis() as u64)
                .query_async(&mut self.redis)
                .await
                .map_err(|error| format!("Redis can't be used: {error}."))?;

            if is_taken {
                return Ok(());
            }
            if started.elapsed() >= TAKE_PATIENCE {
                return Err(format!(
                    "Another relay is running shard {}. Only one can.",
                    self.shard_id
                ));
            }

            if !was_told {
                was_told = true;
                info!(
                    "Another relay still has shard {}. Waiting for it to stop.",
                    self.shard_id
                );
            }

            time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// Stays the owner.
    ///
    /// # Returns
    ///
    /// Only once another relay took the shard.
    pub async fn keep(&self) -> Result<(), String> {
        loop {
            time::sleep(RENEW_EVERY).await;

            // Redis being away is reported where events are published, which goes on after it.
            if self.renew().await == Ok(false) {
                return Err(self.lost());
            }
        }
    }

    /// Says this relay still owns the shard.
    ///
    /// # Returns
    ///
    /// Whether it does.
    pub async fn renew(&self) -> Result<bool, String> {
        redis::cmd("EVAL")
            .arg(RENEW)
            .arg(3)
            .arg(&self.keys.owner)
            .arg(&self.keys.resume)
            .arg(&self.keys.session)
            .arg(&self.owner)
            .arg(LEASE.as_millis() as u64)
            .arg(SESSION_KEPT.as_millis() as u64)
            .query_async(&mut self.redis.clone())
            .await
            .map_err(|error| error.to_string())
    }

    pub fn lost(&self) -> String {
        format!("Another relay took over shard {}.", self.shard_id)
    }

    /// Lets another relay have the shard straight away.
    pub async fn release(mut self) {
        let released = redis::cmd("EVAL")
            .arg(RELEASE)
            .arg(1)
            .arg(&self.keys.owner)
            .arg(&self.owner)
            .query_async::<()>(&mut self.redis)
            .await;

        if let Err(error) = released {
            warning!(
                "Shard {} wasn't given up ({error}). The next relay waits up to 15 s for it.",
                self.shard_id
            );
        }
    }

    /// Finds the session the last relay left, if it can be continued with these settings.
    pub async fn resumable(
        &self,
        shard_count: u32,
        intents: u64,
    ) -> Result<Option<Resumed>, String> {
        let mut redis = self.redis.clone();
        let failed = |error: redis::RedisError| format!("Redis can't be used: {error}.");
        let mut saved: HashMap<String, String> = redis::cmd("HGETALL")
            .arg(&self.keys.resume)
            .query_async(&mut redis)
            .await
            .map_err(failed)?;
        let record: Option<String> = redis::cmd("GET")
            .arg(&self.keys.session)
            .query_async(&mut redis)
            .await
            .map_err(failed)?;
        let record = record.and_then(|record| serde_json::from_str::<SessionRecord>(&record).ok());

        // The record names another session when a TypeScript relay ran in between.
        let is_usable = record.is_some_and(|record| Some(&record.epoch) == saved.get("epoch"))
            && saved.get("shards") == Some(&shard_count.to_string())
            && saved.get("intents") == Some(&intents.to_string());
        if !is_usable {
            return Ok(None);
        }

        Ok((|| {
            Some(Resumed {
                epoch: saved.remove("epoch")?,
                sequence: saved.get("sequence")?.parse().ok()?,
                session_id: saved.remove("session")?,
                url: saved.remove("url")?,
            })
        })())
    }

    /// Adds dispatches to the stream, in order.
    pub async fn append(
        &self,
        dispatches: &[Dispatch],
        shard_count: u32,
        intents: u64,
    ) -> Result<Vec<Appended>, WriteError> {
        let mut pipeline = redis::pipe();

        for dispatch in dispatches {
            let command = pipeline
                .cmd("EVAL")
                .arg(APPEND)
                .arg(3)
                .arg(&self.keys.owner)
                .arg(&self.keys.stream)
                .arg(&self.keys.resume)
                .arg(&self.owner)
                .arg(&dispatch.epoch)
                .arg(dispatch.sequence)
                .arg(dispatch.previous)
                .arg(STREAM_LENGTH)
                .arg(&dispatch.frame);

            if let Some(session) = &dispatch.session {
                command
                    .arg("session")
                    .arg(&session.id)
                    .arg("url")
                    .arg(&session.url)
                    .arg("shards")
                    .arg(shard_count)
                    .arg("intents")
                    .arg(intents);
            }
        }

        let replies: Vec<String> = pipeline
            .query_async(&mut self.redis.clone())
            .await
            .map_err(|error| WriteError::Failed(error.to_string()))?;

        replies
            .into_iter()
            .map(|reply| {
                let id = |text: &str| {
                    StreamId::parse(text)
                        .ok_or_else(|| WriteError::Failed(format!("unexpected answer {text}")))
                };

                match reply.as_str() {
                    "lost" => Err(WriteError::Lost),
                    "gap" => Err(WriteError::Gap),
                    reply => match reply.strip_prefix("had ") {
                        Some(newest) => id(newest).map(Appended::Had),
                        None => id(reply).map(Appended::Added),
                    },
                }
            })
            .collect()
    }

    /// Tells everyone listening to the shard.
    pub async fn announce(&self, frame: &str) -> Result<(), WriteError> {
        self.publish(&self.keys.events, frame).await
    }

    pub async fn publish(&self, channel: &str, message: &str) -> Result<(), WriteError> {
        self.write(
            redis::cmd("EVAL")
                .arg(PUBLISH)
                .arg(1)
                .arg(&self.keys.owner)
                .arg(&self.owner)
                .arg(channel)
                .arg(message),
        )
        .await
    }

    /// Records where a new session starts.
    pub async fn store_session(
        &self,
        dispatch: &Dispatch,
        entry: StreamId,
        shard_count: u32,
    ) -> Result<(), WriteError> {
        let record = serde_json::to_string(&SessionRecord {
            version: 1,
            shard_id: self.shard_id,
            shard_count,
            epoch: dispatch.epoch.clone(),
            sequence: dispatch.sequence,
            stream_id: entry.to_string(),
        });

        self.write(
            redis::cmd("EVAL")
                .arg(STORE_SESSION)
                .arg(2)
                .arg(&self.keys.owner)
                .arg(&self.keys.session)
                .arg(&self.owner)
                .arg(record.map_err(|error| WriteError::Failed(error.to_string()))?)
                .arg(SESSION_KEPT.as_millis() as u64),
        )
        .await
    }

    async fn write(&self, command: &redis::Cmd) -> Result<(), WriteError> {
        let reply: String = command
            .query_async(&mut self.redis.clone())
            .await
            .map_err(|error| WriteError::Failed(error.to_string()))?;

        if reply == "lost" {
            Err(WriteError::Lost)
        } else {
            Ok(())
        }
    }
}

// Writes a shard's events to Redis, in order. While Redis can't be reached they wait here, and
// once too many do, the shard stops reading from Discord until there's room again.

/// How much may wait to be written.
const MAX_ITEMS: usize = 10_000;
const MAX_BYTES: usize = 64 * 1024 * 1024;

/// How many dispatches are written at once.
const BATCH: usize = 100;

const RETRY_DELAY: Duration = Duration::from_millis(500);

/// How often the message half hears how far the stream is when no messages arrive.
const PROGRESS_EVERY: Duration = Duration::from_secs(5);

/// Something to write.
pub enum Work {
    Dispatch(Box<Dispatch>, Option<MessageEvent>),
    /// A heartbeat or lifecycle frame.
    Announce(String),
    Reply {
        channel: String,
        message: String,
    },
}

/// Something to write, and the room it takes up until it's written.
pub struct Item {
    work: Work,
    _room: Option<OwnedSemaphorePermit>,
}

/// Where a shard leaves what should be written.
pub struct Outbox {
    items: mpsc::Sender<Item>,
    room: Arc<Semaphore>,
}

impl Outbox {
    pub fn new() -> (Self, mpsc::Receiver<Item>) {
        let (items, receiver) = mpsc::channel(MAX_ITEMS);
        let room = Arc::new(Semaphore::new(MAX_BYTES));

        (Self { items, room }, receiver)
    }

    /// Queues something once there's room for it.
    pub async fn send(&self, work: Work) {
        let size = match &work {
            Work::Dispatch(dispatch, _) => dispatch.frame.len().min(MAX_BYTES),
            Work::Announce(_) | Work::Reply { .. } => 0,
        };
        let room = Arc::clone(&self.room)
            .acquire_many_owned(size as u32)
            .await
            .ok();

        // It only fails once the publisher stopped, which stops the shard too.
        let _ = self.items.send(Item { work, _room: room }).await;
    }
}

/// Writes what a shard's outbox holds.
pub struct Publisher {
    owned: Owned,
    saves: Saves,
    shard_count: u32,
    intents: u64,
    outage: Outage,
    told: Instant,
}

impl Publisher {
    pub fn new(owned: Owned, saves: Saves, shard_count: u32, intents: u64) -> Self {
        Self {
            owned,
            saves,
            shard_count,
            intents,
            outage: Outage::new("trying again every half second"),
            told: Instant::now(),
        }
    }

    /// Writes until the outbox is gone and empty.
    ///
    /// # Errors
    ///
    /// Returns an error when another relay owns the shard, or the stream isn't what it should be.
    pub async fn run(mut self, mut items: mpsc::Receiver<Item>) -> Result<(), String> {
        let mut received = Vec::new();

        while items.recv_many(&mut received, BATCH).await > 0 {
            let mut batch = Vec::new();
            let mut events = Vec::new();
            let mut rooms = Vec::new();

            for Item { work, _room } in received.drain(..) {
                match work {
                    Work::Dispatch(dispatch, event) => {
                        batch.push(*dispatch);
                        events.push(event);
                        rooms.push(_room);
                    }
                    // A heartbeat says how far the stream is, so that has to be written first.
                    Work::Announce(frame) => {
                        self.append(&mut batch, &mut events).await?;
                        while self
                            .settle(self.owned.announce(&frame).await)
                            .await?
                            .is_none()
                        {}
                    }
                    Work::Reply { channel, message } => {
                        self.append(&mut batch, &mut events).await?;
                        while self
                            .settle(self.owned.publish(&channel, &message).await)
                            .await?
                            .is_none()
                        {}
                    }
                }
            }

            self.append(&mut batch, &mut events).await?;
        }

        Ok(())
    }

    /// Adds dispatches to the stream, and passes on what they do to messages.
    async fn append(
        &mut self,
        batch: &mut Vec<Dispatch>,
        events: &mut Vec<Option<MessageEvent>>,
    ) -> Result<(), String> {
        if batch.is_empty() {
            return Ok(());
        }

        let shard_count = self.shard_count;
        let intents = self.intents;
        let appended = loop {
            let written = self.owned.append(batch, shard_count, intents).await;
            if let Some(appended) = self.settle(written).await? {
                break appended;
            }
        };

        for ((dispatch, event), appended) in batch.drain(..).zip(events.drain(..)).zip(appended) {
            let newest = match appended {
                Appended::Added(id) => {
                    if event.is_some() || self.told.elapsed() >= PROGRESS_EVERY {
                        self.told = Instant::now();
                        self.saves.push(id, event);
                    }
                    id
                }
                // Written before an answer got lost, so its own ID isn't known.
                Appended::Had(newest) => {
                    self.saves.miss(newest);
                    newest
                }
            };

            if dispatch.session.is_some() {
                while self
                    .settle(
                        self.owned
                            .store_session(&dispatch, newest, shard_count)
                            .await,
                    )
                    .await?
                    .is_none()
                {}
            }
        }

        Ok(())
    }

    /// Handles how a write went. When Redis can't be reached, it waits a moment.
    ///
    /// # Returns
    ///
    /// What was written, or none when it should be tried again.
    async fn settle<Written>(
        &mut self,
        written: Result<Written, WriteError>,
    ) -> Result<Option<Written>, String> {
        let problem = match written {
            Ok(written) => {
                if let Some(lasted) = self.outage.recover() {
                    info!("Events reach Redis again after {}.", log::duration(lasted));
                }
                return Ok(Some(written));
            }
            Err(WriteError::Gap) => {
                return Err("Redis' stream isn't where this relay left it.".to_owned());
            }
            // The lease runs out while Redis is away.
            Err(WriteError::Lost) => match self.owned.renew().await {
                Ok(true) => return Ok(None),
                Ok(false) => return Err(self.owned.lost()),
                Err(problem) => problem,
            },
            Err(WriteError::Failed(problem)) => problem,
        };

        if let Some(progress) = self.outage.fail() {
            error!(
                "Events can't be written to Redis ({problem}); {progress}. They wait here meanwhile."
            );
        }

        time::sleep(RETRY_DELAY).await;

        Ok(None)
    }
}

// Tells the log about lost connections: when one is lost, when it takes long to come back, and
// when it's back.

/// How long a shard may be gone before that's worth a warning.
const PATIENCE: Duration = Duration::from_secs(10);

/// Lost connections within this time count as recent.
const RECENT: Duration = Duration::from_secs(5 * 60);

/// A shard's lost connection, and the ones shortly before it.
pub struct Recoveries {
    shard_id: u32,
    lost: Option<Lost>,
    recent: Vec<Instant>,
}

struct Lost {
    since: Instant,
    was_warned: bool,
}

impl Recoveries {
    pub fn new(shard_id: u32) -> Self {
        Self {
            shard_id,
            lost: None,
            recent: Vec::new(),
        }
    }

    pub fn disconnected(&mut self, event: &Disconnect) {
        let now = Instant::now();
        self.recent
            .retain(|time| now.duration_since(*time) < RECENT);
        self.recent.push(now);
        self.lost.get_or_insert(Lost {
            since: now,
            was_warned: false,
        });

        let what_next = match event.recovery {
            Recovery::Resume => " Continuing the session on a new connection.",
            Recovery::Identify => " Starting a new session.",
            Recovery::None => "",
        };
        let line = format!(
            "Shard {} lost its connection to Discord (code {}). {}{what_next}",
            self.shard_id, event.close_code, event.reason
        );

        if event.recovery == Recovery::None {
            error!("{line}");
        } else if self.recent.len() >= 3 {
            warning!("{line} That's {} times in five minutes.", self.recent.len());
        } else if matches!(
            event.cause,
            "discord_reconnect" | "resume_requested" | "normal_close"
        ) {
            info!("{line}");
        } else {
            warning!("{line}");
        }
    }

    /// Notes that connecting didn't work. It goes on trying, so only the first time is logged.
    pub fn connecting_failed(&mut self, problem: &str) {
        if self.lost.is_none() {
            warning!(
                "Shard {} can't connect to Discord ({problem}). Trying until it can.",
                self.shard_id
            );
            self.lost = Some(Lost {
                since: Instant::now(),
                was_warned: false,
            });
        }
    }

    /// Warns once when the shard has been gone for long.
    pub fn check(&mut self) {
        if let Some(lost) = &mut self.lost
            && !lost.was_warned
            && lost.since.elapsed() >= PATIENCE
        {
            lost.was_warned = true;
            warning!(
                "Shard {} has been without a connection to Discord for {}. Still trying.",
                self.shard_id,
                log::duration(lost.since.elapsed())
            );
        }
    }

    pub fn connected(&mut self, is_resumed: bool) {
        let after = self
            .lost
            .take()
            .map(|lost| format!(" after {}", log::duration(lost.since.elapsed())));

        match (is_resumed, after) {
            (true, after) => info!(
                "Shard {} continued its session{}. Discord sent everything it missed.",
                self.shard_id,
                after.unwrap_or_default()
            ),
            (false, Some(after)) => warning!(
                "Shard {} is connected again{after}, with a new session. Discord doesn't send what happened in between.",
                self.shard_id
            ),
            (false, None) => info!("Shard {} connected with a new session.", self.shard_id),
        }
    }
}
