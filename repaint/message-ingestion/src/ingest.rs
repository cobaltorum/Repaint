//! Reads each shard's gateway stream into its file, and lets lookups wait for it to catch up.

use redis::{AsyncConnectionConfig, Value, aio::MultiplexedConnection};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::{sync::watch, time};

use crate::{
    gateway::{GatewayEvent, StreamId, parse_entry},
    log::{self, LINES_PER_INTERVAL, Outage, Stats, info, warning},
    workers::Store,
};

/// How long a reader's `XREAD` waits for new entries, in milliseconds.
const BLOCK_MS: u64 = 1_000;

/// How often a shard that's catching up on a backlog reports its progress.
const CATCH_UP_REPORT: Duration = Duration::from_secs(30);

/// How long a reader waits before retrying after Redis or SQLite fails.
const RETRY_DELAY: Duration = Duration::from_secs(1);

/// Gets the Redis key of a shard's stream, as discord-core's relay names it.
pub fn stream_key(namespace: &str, shard_id: u32) -> String {
    format!("{namespace}:{{shard:{shard_id}}}:stream")
}

/// The last stream entry each shard's file covers.
#[derive(Clone)]
pub struct Progress {
    shards: Arc<[watch::Sender<StreamId>]>,
}

impl Progress {
    pub fn new(shard_count: u32) -> Self {
        Self {
            shards: (0..shard_count)
                .map(|_| watch::channel(StreamId::default()).0)
                .collect(),
        }
    }

    /// Records that a shard's file covers an entry.
    pub fn advance(&self, shard_id: u32, id: StreamId) {
        self.shards[shard_id as usize].send_replace(id);
    }

    /// Gets the last entry a shard's file covers.
    pub fn applied(&self, shard_id: u32) -> StreamId {
        *self.shards[shard_id as usize].borrow()
    }

    /// Waits until a shard's file covers an entry.
    pub async fn wait_for(&self, shard_id: u32, id: StreamId) {
        let mut applied = self.shards[shard_id as usize].subscribe();
        let _ = applied.wait_for(|applied| *applied >= id).await;
    }
}

/// A future returned by a [`StreamHead`].
pub type HeadFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Option<StreamId>, String>> + Send + 'a>>;

/// Finds the newest entry in a shard's stream.
pub trait StreamHead: Send + Sync {
    fn head(&self, shard_id: u32) -> HeadFuture<'_>;
}

/// Reads stream heads from Redis, connecting on first use and again after a failure.
pub struct RedisHead {
    pub client: redis::Client,
    pub namespace: String,
    pub connection: tokio::sync::Mutex<Option<MultiplexedConnection>>,
}

impl RedisHead {
    pub fn new(client: redis::Client, namespace: String) -> Self {
        Self {
            client,
            namespace,
            connection: tokio::sync::Mutex::new(None),
        }
    }

    async fn connection(&self) -> Result<MultiplexedConnection, String> {
        let mut connection = self.connection.lock().await;

        if let Some(connection) = connection.as_ref() {
            return Ok(connection.clone());
        }

        let config = AsyncConnectionConfig::new()
            .set_connection_timeout(Some(Duration::from_secs(1)))
            .set_response_timeout(Some(Duration::from_secs(1)));
        let connected = self
            .client
            .get_multiplexed_async_connection_with_config(&config)
            .await
            .map_err(|error| error.to_string())?;

        *connection = Some(connected.clone());
        Ok(connected)
    }
}

impl StreamHead for RedisHead {
    fn head(&self, shard_id: u32) -> HeadFuture<'_> {
        let key = stream_key(&self.namespace, shard_id);

        Box::pin(async move {
            let mut connection = self.connection().await?;
            let reply = redis::cmd("XREVRANGE")
                .arg(&key)
                .arg("+")
                .arg("-")
                .arg("COUNT")
                .arg(1)
                .query_async::<Value>(&mut connection)
                .await;

            let reply = match reply {
                Ok(reply) => reply,
                Err(error) => {
                    // Reconnect on the next lookup.
                    *self.connection.lock().await = None;
                    return Err(error.to_string());
                }
            };

            Ok(parse_entries(reply)?.first().map(|(id, _)| *id))
        })
    }
}

/// How long lookups skip the barrier after Redis fails to report a stream head.
const UNAVAILABLE_COOLDOWN: Duration = Duration::from_secs(5);

/// Whether the barrier can currently read stream heads.
#[derive(Default)]
struct BarrierHealth {
    /// Until when lookups skip the barrier, after Redis failed to report a stream head.
    unavailable_until: Option<time::Instant>,

    /// The failure in progress, logged when it starts, about once a minute, and when it ends.
    outage: Option<Outage>,
}

/// Makes lookups wait until the shard's file covers everything the bot may already have seen.
#[derive(Clone)]
pub struct Barrier {
    heads: Arc<dyn StreamHead>,
    pub progress: Progress,
    timeout: Duration,
    stats: Arc<Stats>,
    health: Arc<std::sync::Mutex<BarrierHealth>>,
}

impl Barrier {
    pub fn new(
        heads: Arc<dyn StreamHead>,
        progress: Progress,
        timeout: Duration,
        stats: Arc<Stats>,
    ) -> Self {
        Self {
            heads,
            progress,
            timeout,
            stats,
            health: Arc::default(),
        }
    }

    /// Reads a shard stream's newest entry, for the periodic summary. A success also ends an
    /// outage, so recovery is logged even when no lookup happens to need the barrier.
    pub async fn head(&self, shard_id: u32) -> Result<Option<StreamId>, String> {
        let head = self.heads.head(shard_id).await;

        if head.is_ok() {
            self.mark_available();
        }

        head
    }

    /// Waits until the shard's file covers the stream's newest entry, for at most the timeout.
    ///
    /// The bot only handles dispatches that are already in the stream, so once the file covers
    /// the newest entry it covers anything the bot is asking about. When Redis can't report the
    /// head, lookups skip the barrier for a few seconds instead of each waiting out the timeout.
    pub async fn wait(&self, shard_id: u32) {
        if self.timeout.is_zero() || self.is_unavailable() {
            return;
        }

        let deadline = time::Instant::now() + self.timeout;
        let head = match time::timeout_at(deadline, self.heads.head(shard_id)).await {
            Ok(Ok(head)) => head,
            Ok(Err(error)) => return self.mark_unavailable(shard_id, &error),
            Err(_) => return self.mark_unavailable(shard_id, "timed out"),
        };

        self.mark_available();

        let Some(head) = head else {
            return;
        };
        if self.progress.applied(shard_id) >= head {
            return;
        }

        Stats::add(&self.stats.barrier_waits, 1);

        let waited = time::timeout_at(deadline, self.progress.wait_for(shard_id, head)).await;
        if waited.is_err() {
            Stats::add(&self.stats.barrier_timeouts, 1);
        }
    }

    fn is_unavailable(&self) -> bool {
        let health = self.health.lock().expect("barrier mutex poisoned");
        health
            .unavailable_until
            .is_some_and(|until| time::Instant::now() < until)
    }

    /// Skips the barrier for a while after a failure.
    fn mark_unavailable(&self, shard_id: u32, error: &str) {
        let mut health = self.health.lock().expect("barrier mutex poisoned");

        health.unavailable_until = Some(time::Instant::now() + UNAVAILABLE_COOLDOWN);

        let outage = health
            .outage
            .get_or_insert_with(|| Outage::new("lookups check again after 5 seconds"));

        if let Some(progress) = outage.fail() {
            warning!(
                "Can't read shard {shard_id}'s stream head from Redis ({error}); {progress}. Until it's back, lookups that miss a message answer without waiting for the stream, so a message sent moments earlier may be reported as missing."
            );
        }
    }

    fn mark_available(&self) {
        let mut health = self.health.lock().expect("barrier mutex poisoned");

        if let Some(lasted) = health.outage.as_mut().and_then(Outage::recover) {
            info!(
                "Reading stream heads from Redis again after {}; lookups wait for the stream again.",
                log::duration(lasted)
            );
        }
    }
}

/// What a shard reader needs.
pub struct Reader {
    pub client: redis::Client,
    pub namespace: String,
    pub shard_id: u32,
    pub batch_size: usize,
    pub store: Store,
    pub progress: Progress,
    pub stats: Arc<Stats>,
    pub stopping: watch::Receiver<bool>,
}

/// A backlog a reader is working through, after starting or reconnecting.
struct CatchUp {
    started: time::Instant,
    entries: u64,
    messages: u64,
    last_report: time::Instant,
}

impl CatchUp {
    fn new() -> Self {
        let now = time::Instant::now();

        Self {
            started: now,
            entries: 0,
            messages: 0,
            last_report: now,
        }
    }
}

impl Reader {
    /// Reads the shard's stream into its file until the service stops.
    pub async fn run(mut self) {
        let shard_id = self.shard_id;
        let Some(mut cursor) = self.load_cursor().await else {
            return;
        };
        let key = stream_key(&self.namespace, shard_id);
        // XREAD BLOCK holds the connection, so it needs a response timeout longer than the block.
        let config = AsyncConnectionConfig::new()
            .set_connection_timeout(Some(Duration::from_secs(5)))
            .set_response_timeout(Some(Duration::from_millis(BLOCK_MS + 5_000)));
        let mut redis_outage = Outage::default();
        let mut has_connected = false;

        self.progress.advance(shard_id, cursor);

        while !*self.stopping.borrow() {
            let mut connection = match self
                .client
                .get_multiplexed_async_connection_with_config(&config)
                .await
            {
                Ok(connection) => connection,
                Err(error) => {
                    if let Some(progress) = redis_outage.fail() {
                        warning!(
                            "Shard {shard_id} can't connect to Redis ({error}); {progress}. New messages wait in the stream until it's back."
                        );
                    }
                    self.pause().await;
                    continue;
                }
            };

            if let Some(lasted) = redis_outage.recover() {
                info!(
                    "Shard {shard_id} reconnected to Redis after {}; reading from {}.",
                    log::duration(lasted),
                    describe_cursor(cursor)
                );
            } else if !has_connected {
                let from = if cursor == StreamId::default() {
                    "the start of the stream, since this file has no saved position".to_owned()
                } else {
                    format!("{cursor}, where it stopped")
                };
                info!("Shard {shard_id} connected to Redis; reading {key} from {from}.");
            }

            has_connected = true;
            self.report_trimmed(&mut connection, &key, cursor).await;

            let mut catch_up = Some(CatchUp::new());

            loop {
                if *self.stopping.borrow() {
                    return;
                }

                let mut command = redis::cmd("XREAD");
                command
                    .arg("COUNT")
                    .arg(self.batch_size)
                    .arg("BLOCK")
                    .arg(BLOCK_MS)
                    .arg("STREAMS")
                    .arg(&key)
                    .arg(cursor.to_string());
                let read = command.query_async::<Value>(&mut connection);

                let reply = tokio::select! {
                    reply = read => reply,
                    _ = self.stopping.changed() => return,
                };

                let entries = match reply
                    .map_err(|error| error.to_string())
                    .and_then(parse_read)
                {
                    Ok(entries) => entries,
                    Err(error) => {
                        if let Some(progress) = redis_outage.fail() {
                            warning!(
                                "Shard {shard_id} lost its Redis connection while reading ({error}); {progress}. It resumes from {}.",
                                describe_cursor(cursor)
                            );
                        }
                        self.pause().await;
                        break;
                    }
                };

                let read_count = entries.len();
                let Some(&(last, _)) = entries.last() else {
                    finish_catch_up(shard_id, catch_up.take());
                    continue;
                };

                Stats::add(&self.stats.stream_entries, read_count as u64);

                let events = to_events(shard_id, entries, &self.stats);
                let Some(inserted) = self.apply(events, last).await else {
                    return;
                };
                cursor = last;

                if let Some(catch_up) = catch_up.as_mut() {
                    catch_up.entries += read_count as u64;
                    catch_up.messages += inserted as u64;

                    if catch_up.last_report.elapsed() >= CATCH_UP_REPORT {
                        catch_up.last_report = time::Instant::now();
                        info!(
                            "Shard {shard_id} is still catching up: {} read so far, now at {last}, which is {} behind.",
                            log::plural(catch_up.entries, "entry", "entries"),
                            log::duration(behind(last))
                        );
                    }
                }

                // A short batch means the reader has reached the end of the stream.
                if read_count < self.batch_size {
                    finish_catch_up(shard_id, catch_up.take());
                }
            }
        }
    }

    /// Reads the cursor saved in the shard's file, retrying until it can.
    async fn load_cursor(&mut self) -> Option<StreamId> {
        let mut outage = Outage::default();

        loop {
            match self
                .store
                .submit_internal(self.shard_id, |database| database.cursor())
                .await
            {
                Ok(cursor) => {
                    if let Some(lasted) = outage.recover() {
                        info!(
                            "Shard {} opened its file after {}.",
                            self.shard_id,
                            log::duration(lasted)
                        );
                    }
                    return Some(cursor.unwrap_or_default());
                }
                Err(error) => {
                    if let Some(progress) = outage.fail() {
                        log::error!(
                            "Shard {} can't open its file ({error:?}); {progress}. Nothing is stored for this shard until it opens. Check that the data folder is mounted and writable by uid 1000.",
                            self.shard_id
                        );
                    }
                    if !self.pause().await {
                        return None;
                    }
                }
            }
        }
    }

    /// Writes a batch, retrying until it's stored, then records the shard's new position.
    ///
    /// # Returns
    ///
    /// How many messages were new, or None when the service started stopping first.
    async fn apply(&mut self, events: Vec<GatewayEvent>, last: StreamId) -> Option<usize> {
        let deletions = events
            .iter()
            .map(|event| match event {
                GatewayEvent::Deleted { message_ids, .. } => message_ids.len() as u64,
                GatewayEvent::Created(_) => 0,
            })
            .sum();
        let events = Arc::new(events);
        let mut outage = Outage::default();

        let inserted = loop {
            let batch = Arc::clone(&events);
            let result = self
                .store
                .submit_internal(self.shard_id, move |database| {
                    database.apply_batch(&batch, last)
                })
                .await;

            match result {
                Ok(inserted) => break inserted,
                Err(error) => {
                    if let Some(progress) = outage.fail() {
                        log::error!(
                            "Shard {} can't write a batch ending at {last} ({error:?}); {progress}. Reading is paused, so nothing is lost while the stream still holds it. Check the disk has free space.",
                            self.shard_id
                        );
                    }
                    // Stopping now leaves the cursor before this batch, so it's read again.
                    if !self.pause().await {
                        return None;
                    }
                }
            }
        };

        if let Some(lasted) = outage.recover() {
            info!(
                "Shard {} is writing again after {}.",
                self.shard_id,
                log::duration(lasted)
            );
        }

        Stats::add(&self.stats.stream_messages, inserted as u64);
        Stats::add(&self.stats.stream_deletions, deletions);
        self.progress.advance(self.shard_id, last);
        Some(inserted)
    }

    /// Warns when the stream no longer holds the entries after the cursor.
    async fn report_trimmed(
        &self,
        connection: &mut MultiplexedConnection,
        key: &str,
        cursor: StreamId,
    ) {
        if cursor == StreamId::default() {
            return;
        }

        let first = redis::cmd("XRANGE")
            .arg(key)
            .arg("-")
            .arg("+")
            .arg("COUNT")
            .arg(1)
            .query_async::<Value>(connection)
            .await
            .map_err(|error| error.to_string())
            .and_then(parse_entries);

        if let Ok(entries) = first
            && let Some(&(oldest, _)) = entries.first()
            && oldest > cursor
        {
            warning!(
                "Shard {}'s stream was trimmed past its saved position {cursor}; messages between then and {oldest} were never stored. This happens when the service is down longer than the stream's retention.",
                self.shard_id
            );
        }
    }

    /// Waits before retrying.
    ///
    /// # Returns
    ///
    /// False when the service started stopping meanwhile.
    async fn pause(&mut self) -> bool {
        tokio::select! {
            _ = time::sleep(RETRY_DELAY) => !*self.stopping.borrow(),
            _ = self.stopping.changed() => false,
        }
    }
}

/// Names a reader's position for logs.
fn describe_cursor(cursor: StreamId) -> String {
    if cursor == StreamId::default() {
        "the start of the stream".to_owned()
    } else {
        cursor.to_string()
    }
}

/// Logs the end of a backlog, when the reader had one to work through.
fn finish_catch_up(shard_id: u32, catch_up: Option<CatchUp>) {
    let Some(catch_up) = catch_up else {
        return;
    };

    if catch_up.entries == 0 {
        info!("Shard {shard_id} is up to date with its stream.");
        return;
    }

    info!(
        "Shard {shard_id} caught up: read {} and stored {} in {}.",
        log::plural(catch_up.entries, "stream entry", "stream entries"),
        log::plural(catch_up.messages, "new message", "new messages"),
        log::duration(catch_up.started.elapsed())
    );
}

/// Gets how far behind the current time a stream entry is.
pub fn behind(id: StreamId) -> Duration {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    Duration::from_millis(now.saturating_sub(id.milliseconds))
}

/// Parses a batch's entries, skipping ones that aren't valid dispatches.
///
/// The first few invalid entries between summaries are logged; the rest are only counted.
fn to_events(
    shard_id: u32,
    entries: Vec<(StreamId, Option<String>)>,
    stats: &Stats,
) -> Vec<GatewayEvent> {
    let mut events = Vec::with_capacity(entries.len());

    for (id, data) in entries {
        let error = match data.as_deref().map(parse_entry) {
            Some(Ok(Some(event))) => {
                events.push(event);
                continue;
            }
            Some(Ok(None)) => continue,
            Some(Err(error)) => error,
            None => "it has no data field".to_owned(),
        };

        if Stats::add(&stats.invalid_entries, 1) < LINES_PER_INTERVAL {
            warning!(
                "Skipped shard {shard_id}'s stream entry {id}: {error}. If many entries fail, the gateway relay's format may have changed."
            );
        }
    }

    events
}

/// Reads an `XREAD` reply: none when it timed out, otherwise one stream's entries.
fn parse_read(reply: Value) -> Result<Vec<(StreamId, Option<String>)>, String> {
    let streams = match reply {
        Value::Nil => return Ok(Vec::new()),
        Value::Array(streams) => streams,
        // RESP3 replies with a map of stream names to entries.
        Value::Map(streams) => streams
            .into_iter()
            .map(|(key, entries)| Value::Array(vec![key, entries]))
            .collect(),
        other => return Err(format!("unexpected XREAD reply {other:?}")),
    };

    // Some Redis-compatible services unwrap the single stream's [name, entries] pair.
    let streams = if matches!(
        streams.first(),
        Some(Value::BulkString(_) | Value::SimpleString(_))
    ) {
        vec![Value::Array(streams)]
    } else {
        streams
    };

    let mut entries = Vec::new();

    for stream in streams {
        let Value::Array(mut pair) = stream else {
            return Err("unexpected XREAD stream".to_owned());
        };
        if pair.len() != 2 {
            return Err("unexpected XREAD stream".to_owned());
        }

        entries.extend(parse_entries(pair.pop().expect("the pair has two values"))?);
    }

    Ok(entries)
}

/// Reads a list of stream entries, each an ID and its field/value list.
fn parse_entries(reply: Value) -> Result<Vec<(StreamId, Option<String>)>, String> {
    let entries = match reply {
        Value::Nil => return Ok(Vec::new()),
        Value::Array(entries) => entries,
        other => return Err(format!("unexpected stream entries {other:?}")),
    };

    entries
        .into_iter()
        .map(|entry| {
            let Value::Array(entry) = entry else {
                return Err("unexpected stream entry".to_owned());
            };
            let [id, fields] =
                <[Value; 2]>::try_from(entry).map_err(|_| "unexpected stream entry".to_owned())?;
            let id = text(id)
                .as_deref()
                .and_then(StreamId::parse)
                .ok_or_else(|| "invalid stream entry ID".to_owned())?;

            let fields = match fields {
                Value::Array(fields) => fields,
                Value::Map(fields) => fields
                    .into_iter()
                    .flat_map(|(key, value)| [key, value])
                    .collect(),
                _ => return Err("unexpected stream entry fields".to_owned()),
            };

            let mut fields = fields.into_iter();
            let mut data = None;

            while let (Some(name), Some(value)) = (fields.next(), fields.next()) {
                if text(name).as_deref() == Some("data") {
                    data = text(value);
                }
            }

            Ok((id, data))
        })
        .collect()
}

/// Reads a Redis string reply.
fn text(value: Value) -> Option<String> {
    match value {
        Value::BulkString(bytes) => String::from_utf8(bytes).ok(),
        Value::SimpleString(text) => Some(text),
        Value::VerbatimString { text, .. } => Some(text),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn bulk(text: &str) -> Value {
        Value::BulkString(text.as_bytes().to_vec())
    }

    fn entry(id: &str, data: &str) -> Value {
        Value::Array(vec![bulk(id), Value::Array(vec![bulk("data"), bulk(data)])])
    }

    #[test]
    fn reads_an_xread_reply() {
        let reply = Value::Array(vec![Value::Array(vec![
            bulk("repaint:{shard:0}:stream"),
            Value::Array(vec![entry("1-0", "a"), entry("1-1", "b")]),
        ])]);

        let entries = parse_read(reply).unwrap();

        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[1],
            (
                StreamId {
                    milliseconds: 1,
                    sequence: 1
                },
                Some("b".to_owned())
            )
        );
    }

    #[test]
    fn reads_an_unwrapped_or_empty_reply() {
        let unwrapped = Value::Array(vec![
            bulk("repaint:{shard:0}:stream"),
            Value::Array(vec![entry("2-0", "a")]),
        ]);

        assert_eq!(parse_read(unwrapped).unwrap().len(), 1);
        assert!(parse_read(Value::Nil).unwrap().is_empty());
    }

    #[test]
    fn names_streams_like_discord_core() {
        assert_eq!(stream_key("repaint", 3), "repaint:{shard:3}:stream");
    }

    struct FixedHead(Mutex<Option<StreamId>>);

    impl StreamHead for FixedHead {
        fn head(&self, _shard_id: u32) -> HeadFuture<'_> {
            let head = *self.0.lock().unwrap();
            Box::pin(async move { Ok(head) })
        }
    }

    fn barrier(head: Option<StreamId>, timeout: Duration) -> Barrier {
        Barrier::new(
            Arc::new(FixedHead(Mutex::new(head))),
            Progress::new(1),
            timeout,
            Arc::default(),
        )
    }

    /// A Redis that's down: every head lookup fails, and the test counts them.
    struct FailingHead(std::sync::atomic::AtomicUsize);

    impl StreamHead for FailingHead {
        fn head(&self, _shard_id: u32) -> HeadFuture<'_> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Err("connection refused".to_owned()) })
        }
    }

    #[tokio::test]
    async fn skips_redis_for_a_while_after_it_fails() {
        let head = Arc::new(FailingHead(std::sync::atomic::AtomicUsize::new(0)));
        let barrier = Barrier::new(
            head.clone(),
            Progress::new(1),
            Duration::from_secs(5),
            Arc::default(),
        );

        for _ in 0..3 {
            time::timeout(Duration::from_millis(100), barrier.wait(0))
                .await
                .unwrap();
        }

        assert_eq!(head.0.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn waits_until_the_file_covers_the_head() {
        let head = StreamId {
            milliseconds: 5,
            sequence: 0,
        };
        let barrier = barrier(Some(head), Duration::from_secs(5));
        let progress = barrier.progress.clone();

        let waiting = tokio::spawn(async move { barrier.wait(0).await });
        time::sleep(Duration::from_millis(20)).await;
        assert!(!waiting.is_finished());

        progress.advance(0, head);
        time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn stops_waiting_after_the_timeout() {
        let barrier = barrier(
            Some(StreamId {
                milliseconds: 5,
                sequence: 0,
            }),
            Duration::from_millis(30),
        );

        time::timeout(Duration::from_secs(1), barrier.wait(0))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn passes_an_empty_stream() {
        let barrier = barrier(None, Duration::from_secs(5));

        time::timeout(Duration::from_millis(100), barrier.wait(0))
            .await
            .unwrap();
    }
}
