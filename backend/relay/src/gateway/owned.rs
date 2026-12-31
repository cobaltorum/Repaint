//! A shard's keys in Redis. Only the relay that owns the shard writes to them, and every write
//! checks that, so two relays can never mix their events in one stream.

use std::{collections::HashMap, time::Duration};

use redis::aio::ConnectionManager;
use repaint_service::{
    info,
    stream::{StreamId, stream_key},
    warning,
};
use serde::{Deserialize, Serialize};
use tokio::time::{self, Instant};
use uuid::Uuid;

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
