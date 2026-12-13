//! Machine-local automod service and its framed IPC protocol.
//!
//! Each guild is assigned to one worker for the lifetime of the process. The worker owns the
//! compiled engine and stateful windows, so message inspection requires no shared matcher lock.

use crossbeam_channel::{Receiver, Sender, TrySendError};
mod tcp;

use repaint_automod::{AutomodEngine, AutomodMessageInput};
use serde::Serialize;
use std::{
    collections::HashMap,
    env, io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
};

// Client request opcodes.
const OP_UPSERT: u8 = 1;
const OP_DELETE: u8 = 2;
const OP_INSPECT: u8 = 3;
const OP_PING: u8 = 4;
const OP_STATS: u8 = 5;

// Successful response opcodes.
const RESPONSE_UPSERT: u8 = 129;
const RESPONSE_DELETE: u8 = 130;
const RESPONSE_INSPECT: u8 = 131;
const RESPONSE_PONG: u8 = 132;
const RESPONSE_STATS: u8 = 133;
const RESPONSE_ERROR: u8 = 255;

// Machine-readable error codes returned inside RESPONSE_ERROR frames.
const ERROR_INVALID_REQUEST: u16 = 1;
const ERROR_CONFIG_MISS: u16 = 2;
const ERROR_OVERLOADED: u16 = 3;
const ERROR_INTERNAL: u16 = 4;
const DEFAULT_GUILD_QUEUE_CAPACITY: usize = 32;
// How long an inspection may wait and run, timed from when it arrives here. The bot's own deadline
// is read on another machine's clock, so comparing it with this one fails whenever they drift apart.
const INSPECTION_BUDGET_MS: f64 = 1_000.0;

// Per-worker backpressure and protocol allocation bounds.
const DEFAULT_QUEUE_CAPACITY: usize = 1_024;
const MAXIMUM_FRAME_SIZE: usize = 32 * 1024 * 1024;

/// Routes guild operations to stable, independently bounded worker queues.
#[derive(Clone)]
struct Dispatcher {
    /// Worker senders indexed by the guild routing function.
    workers: Arc<[Sender<QueuedJob>]>,

    /// Counters and gauges shared by the socket handlers and workers.
    stats: Arc<ServiceStats>,

    /// Queued and executing operations per guild; removed when the operation completes.
    pending: Arc<Mutex<HashMap<String, usize>>>,

    /// Maximum queued and executing operations belonging to one guild.
    guild_queue_capacity: usize,
}

/// Process-wide counters exposed to Repaint's stats command.
struct ServiceStats {
    /// Number of messages successfully inspected by a worker.
    inspected_messages: AtomicU64,

    /// Number of native rule matches returned by inspections.
    matched_rules: AtomicU64,

    /// Inspections that failed, expired, or contained at least one incomplete trigger.
    failed_inspections: AtomicU64,

    /// Operations rejected by guild admission, saturated worker queues, or stopped workers.
    rejected_operations: AtomicU64,

    /// Number of guild engines currently loaded across all workers.
    loaded_guilds: AtomicU64,
}

impl ServiceStats {
    /// Creates an empty service statistics snapshot.
    fn new() -> Self {
        Self {
            inspected_messages: AtomicU64::new(0),
            matched_rules: AtomicU64::new(0),
            failed_inspections: AtomicU64::new(0),
            rejected_operations: AtomicU64::new(0),
            loaded_guilds: AtomicU64::new(0),
        }
    }
}

/// One operation executed by the worker which owns a guild.
enum Job {
    /// Compiles or replaces a guild configuration.
    Upsert {
        guild_id: String,
        revision: String,
        config: String,
        request_id: u32,
        responses: mpsc::Sender<Vec<u8>>,
    },
    /// Removes a compiled guild engine and its stateful windows.
    Delete {
        guild_id: String,
        request_id: u32,
        responses: mpsc::Sender<Vec<u8>>,
    },
    /// Inspects one message with an expected configuration revision.
    Inspect {
        guild_id: String,
        revision: String,
        deadline: f64,
        message: AutomodMessageInput,
        request_id: u32,
        responses: mpsc::Sender<Vec<u8>>,
    },
}

/// An admitted operation whose reservation remains held while queued and executing.
struct QueuedJob {
    job: Job,
    _permit: GuildPermit,
}

/// Releases guild admission on success, rejection, worker shutdown, and compilation failure.
struct GuildPermit {
    guild_id: String,
    counts: Arc<Mutex<HashMap<String, usize>>>,
}

impl Drop for GuildPermit {
    fn drop(&mut self) {
        let mut counts = self.counts.lock().expect("guild admission mutex poisoned");
        if let Some(count) = counts.get_mut(&self.guild_id) {
            *count -= 1;
            if *count == 0 {
                counts.remove(&self.guild_id);
            }
        }
    }
}

/// A compiled guild engine and the revision from which it was built.
struct GuildEngine {
    /// Stable configuration hash supplied by Repaint.
    revision: String,

    /// Matcher and state owned exclusively by this worker.
    engine: AutomodEngine,
}

impl Dispatcher {
    /// Starts the inspection workers and creates their bounded input queues.
    ///
    /// # Arguments
    ///
    /// * `worker_count` - Number of independent guild partitions.
    /// * `queue_capacity` - Maximum queued operations per worker.
    fn new(worker_count: usize, queue_capacity: usize) -> Self {
        let stats = Arc::new(ServiceStats::new());
        let mut workers = Vec::with_capacity(worker_count);

        for index in 0..worker_count {
            let (sender, receiver) = crossbeam_channel::bounded(queue_capacity);
            let worker_stats = Arc::clone(&stats);
            thread::Builder::new()
                .name(format!("automod-{index}"))
                .spawn(move || run_worker(receiver, worker_stats))
                .expect("failed to start an automod worker");
            workers.push(sender);
        }

        Self {
            workers: workers.into(),
            stats,
            pending: Arc::new(Mutex::new(HashMap::new())),
            guild_queue_capacity: environment_usize("AUTOMOD_GUILD_QUEUE_CAPACITY")
                .unwrap_or(DEFAULT_GUILD_QUEUE_CAPACITY)
                .clamp(1, queue_capacity.clamp(1, 256)),
        }
    }

    /// Routes an operation without waiting when the selected worker is saturated.
    ///
    /// Returns `false` when the queue is full or its worker has stopped.
    fn dispatch(&self, guild_id: &str, job: Job) -> bool {
        let index = worker_index(guild_id, self.workers.len());

        let mut counts = self.pending.lock().expect("guild admission mutex poisoned");
        let count = counts.entry(guild_id.to_owned()).or_default();
        if *count >= self.guild_queue_capacity {
            self.stats
                .rejected_operations
                .fetch_add(1, Ordering::Relaxed);
            return false;
        }
        *count += 1;
        drop(counts);
        let queued = QueuedJob {
            job,
            _permit: GuildPermit {
                guild_id: guild_id.to_owned(),
                counts: Arc::clone(&self.pending),
            },
        };
        match self.workers[index].try_send(queued) {
            Ok(()) => true,
            Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => {
                self.stats
                    .rejected_operations
                    .fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }

    /// Creates the serializable statistics payload for the service.
    fn snapshot(&self) -> ServiceStatsSnapshot {
        (
            self.stats.inspected_messages.load(Ordering::Relaxed),
            self.stats.matched_rules.load(Ordering::Relaxed),
            self.stats.failed_inspections.load(Ordering::Relaxed),
            self.stats.rejected_operations.load(Ordering::Relaxed),
            self.stats.loaded_guilds.load(Ordering::Relaxed),
            self.workers.len() as u64,
            self.workers
                .first()
                .map_or(0, |worker| worker.capacity().unwrap_or(0) as u64),
            self.workers
                .iter()
                .map(|worker| worker.len() as u64)
                .collect(),
        )
    }
}

/// Positional service statistics returned over the local socket.
type ServiceStatsSnapshot = (u64, u64, u64, u64, u64, u64, u64, Vec<u64>);

/// Starts the worker pool and listens for local Repaint processes.
#[tokio::main(worker_threads = 2)]
async fn main() -> io::Result<()> {
    let worker_count = environment_usize("AUTOMOD_WORKERS")
        .unwrap_or_else(|| thread::available_parallelism().map_or(1, usize::from))
        .clamp(1, 64);
    let queue_capacity = environment_usize("AUTOMOD_QUEUE_CAPACITY")
        .unwrap_or(DEFAULT_QUEUE_CAPACITY)
        .clamp(1, 16_384);
    let dispatcher = Dispatcher::new(worker_count, queue_capacity);

    eprintln!("Repaint automod engine started with {worker_count} inspection workers.");
    match env::var("AUTOMOD_TCP") {
        Ok(address) if !address.is_empty() => {
            tcp::listen(&address, move |stream| {
                let dispatcher = dispatcher.clone();
                async move {
                    if let Err(error) = handle_connection(stream, dispatcher).await {
                        eprintln!("Automod client disconnected with an error: {error}");
                    }
                }
            })
            .await
        }
        _ => listen(dispatcher).await,
    }
}

/// Owns and mutates every engine assigned to one worker partition.
///
/// A blocking worker thread is intentional: automod inspection is CPU-bound, and keeping it off
/// Tokio prevents expensive rules from delaying socket reads and writes.
fn run_worker(receiver: Receiver<QueuedJob>, stats: Arc<ServiceStats>) {
    let mut guilds = HashMap::<String, GuildEngine>::new();

    while let Ok(queued) = receiver.recv() {
        match queued.job {
            Job::Upsert {
                guild_id,
                revision,
                config,
                request_id,
                responses,
            } => {
                if let Some(guild) = guilds.get(&guild_id)
                    && guild.revision == revision
                {
                    send_response(
                        &responses,
                        RESPONSE_UPSERT,
                        request_id,
                        &(revision, guild.engine.memory_usage() as u64),
                    );
                    continue;
                }

                match AutomodEngine::new(config) {
                    Ok(engine) => {
                        let memory_usage = engine.memory_usage() as u64;
                        let replaced = guilds.insert(
                            guild_id,
                            GuildEngine {
                                revision: revision.clone(),
                                engine,
                            },
                        );
                        if replaced.is_none() {
                            stats.loaded_guilds.fetch_add(1, Ordering::Relaxed);
                        }
                        send_response(
                            &responses,
                            RESPONSE_UPSERT,
                            request_id,
                            &(revision, memory_usage),
                        );
                    }
                    Err(error) => send_error(&responses, request_id, ERROR_INVALID_REQUEST, error),
                }
            }
            Job::Delete {
                guild_id,
                request_id,
                responses,
            } => {
                let removed = guilds.remove(&guild_id).is_some();
                if removed {
                    stats.loaded_guilds.fetch_sub(1, Ordering::Relaxed);
                }
                send_response(&responses, RESPONSE_DELETE, request_id, &(removed,));
            }
            Job::Inspect {
                guild_id,
                revision,
                deadline,
                message,
                request_id,
                responses,
            } => {
                if unix_time_millis() >= deadline {
                    stats.failed_inspections.fetch_add(1, Ordering::Relaxed);
                    send_error(
                        &responses,
                        request_id,
                        ERROR_OVERLOADED,
                        "The automod inspection expired in the queue.".to_owned(),
                    );
                    continue;
                }

                let Some(guild) = guilds.get_mut(&guild_id) else {
                    stats.failed_inspections.fetch_add(1, Ordering::Relaxed);
                    send_error(
                        &responses,
                        request_id,
                        ERROR_CONFIG_MISS,
                        "The guild configuration is not loaded.".to_owned(),
                    );
                    continue;
                };

                if guild.revision != revision {
                    stats.failed_inspections.fetch_add(1, Ordering::Relaxed);
                    send_error(
                        &responses,
                        request_id,
                        ERROR_CONFIG_MISS,
                        "The guild configuration revision is stale.".to_owned(),
                    );
                    continue;
                }

                let inspection = guild.engine.inspect(message);
                if unix_time_millis() >= deadline {
                    stats.failed_inspections.fetch_add(1, Ordering::Relaxed);
                    send_error(
                        &responses,
                        request_id,
                        ERROR_OVERLOADED,
                        "The automod inspection expired before completion.".to_owned(),
                    );
                    continue;
                }
                if !inspection.limited_rule_indexes.is_empty() {
                    stats.failed_inspections.fetch_add(1, Ordering::Relaxed);
                }
                stats.inspected_messages.fetch_add(1, Ordering::Relaxed);
                stats
                    .matched_rules
                    .fetch_add(inspection.matches.len() as u64, Ordering::Relaxed);
                send_response(&responses, RESPONSE_INSPECT, request_id, &inspection);
            }
        }
    }
}

/// Reads framed requests from one persistent client and writes multiplexed responses.
///
/// The wire format is a four-byte big-endian frame length followed by an opcode, request ID, and
/// MessagePack payload. Request IDs allow responses to complete out of order.
async fn handle_connection<Stream>(stream: Stream, dispatcher: Dispatcher) -> io::Result<()>
where
    Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (responses, mut response_receiver) = mpsc::channel::<Vec<u8>>(128);
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = response_receiver.recv().await {
            writer.write_all(&frame).await?;
        }

        Ok::<(), io::Error>(())
    });

    loop {
        let size = match reader.read_u32().await {
            Ok(size) => size as usize,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error),
        };

        if !(5..=MAXIMUM_FRAME_SIZE).contains(&size) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "received an invalid automod frame size",
            ));
        }

        let mut frame = vec![0; size];
        reader.read_exact(&mut frame).await?;

        let opcode = frame[0];
        let request_id = u32::from_be_bytes(frame[1..5].try_into().expect("request ID is missing"));
        let payload = &frame[5..];

        if opcode == OP_PING {
            send_response(&responses, RESPONSE_PONG, request_id, &(4u8,));
            continue;
        }

        if opcode == OP_STATS {
            send_response(
                &responses,
                RESPONSE_STATS,
                request_id,
                &dispatcher.snapshot(),
            );
            continue;
        }

        let job = match decode_job(opcode, request_id, payload, responses.clone()) {
            Ok(job) => job,
            Err(error) => {
                send_error(&responses, request_id, ERROR_INVALID_REQUEST, error);
                continue;
            }
        };
        let guild_id = job_guild_id(&job).to_owned();

        if !dispatcher.dispatch(&guild_id, job) {
            send_error(
                &responses,
                request_id,
                ERROR_OVERLOADED,
                "The automod inspection queue is full.".to_owned(),
            );
        }
    }

    drop(responses);
    writer_task.await.map_err(io::Error::other)??;
    Ok(())
}

/// Decodes an operation-specific MessagePack payload into a worker job.
fn decode_job(
    opcode: u8,
    request_id: u32,
    payload: &[u8],
    responses: mpsc::Sender<Vec<u8>>,
) -> Result<Job, String> {
    match opcode {
        OP_UPSERT => {
            let (guild_id, revision, config) = rmp_serde::from_slice(payload)
                .map_err(|error| format!("The configuration request is invalid: {error}"))?;

            Ok(Job::Upsert {
                guild_id,
                revision,
                config,
                request_id,
                responses,
            })
        }
        OP_DELETE => {
            let (guild_id,) = rmp_serde::from_slice(payload)
                .map_err(|error| format!("The deletion request is invalid: {error}"))?;

            Ok(Job::Delete {
                guild_id,
                request_id,
                responses,
            })
        }
        OP_INSPECT => {
            let (guild_id, revision, deadline, message) = rmp_serde::from_slice(payload)
                .map_err(|error| format!("The inspection request is invalid: {error}"))?;

            let message: AutomodMessageInput = message;
            let deadline: f64 = deadline;
            // Inspection includes the outer text and one forwarded snapshot, each up to
            // 4,000 UTF-16 units, separated by a newline. Matcher work remains bounded.
            if !deadline.is_finite()
                || !message.timestamp.is_finite()
                || message.content.len() > 32_004
                || message.content.encode_utf16().count() > 8_001
                || message.role_ids.len() > 1_024
                || message.guild_id != guild_id
            {
                return Err("The inspection exceeds Discord message bounds or has invalid timing or guild data.".to_owned());
            }
            Ok(Job::Inspect {
                guild_id,
                revision,
                deadline: unix_time_millis() + INSPECTION_BUDGET_MS,
                message,
                request_id,
                responses,
            })
        }
        _ => Err(format!("Unknown automod opcode {opcode}.")),
    }
}

/// Returns the guild ID used to route a worker job.
fn job_guild_id(job: &Job) -> &str {
    match job {
        Job::Upsert { guild_id, .. }
        | Job::Delete { guild_id, .. }
        | Job::Inspect { guild_id, .. } => guild_id,
    }
}

/// Serializes and queues a successful response for one client connection.
fn send_response<Value: Serialize>(
    sender: &mpsc::Sender<Vec<u8>>,
    opcode: u8,
    request_id: u32,
    value: &Value,
) {
    match encode_frame(opcode, request_id, value) {
        Ok(frame) => {
            let _ = sender.try_send(frame);
        }
        Err(error) => send_error(sender, request_id, ERROR_INTERNAL, error.to_string()),
    }
}

/// Serializes and queues a protocol error for one request.
fn send_error(sender: &mpsc::Sender<Vec<u8>>, request_id: u32, code: u16, message: String) {
    if let Ok(frame) = encode_frame(RESPONSE_ERROR, request_id, &(code, message)) {
        let _ = sender.try_send(frame);
    }
}

/// Encodes one length-prefixed response frame.
fn encode_frame<Value: Serialize>(
    opcode: u8,
    request_id: u32,
    value: &Value,
) -> io::Result<Vec<u8>> {
    let payload = rmp_serde::to_vec(value).map_err(io::Error::other)?;
    let size = 5usize
        .checked_add(payload.len())
        .filter(|size| *size <= MAXIMUM_FRAME_SIZE)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "automod frame is too large"))?;
    let mut frame = Vec::with_capacity(size + 4);

    frame.extend_from_slice(&(size as u32).to_be_bytes());
    frame.push(opcode);
    frame.extend_from_slice(&request_id.to_be_bytes());
    frame.extend_from_slice(&payload);
    Ok(frame)
}

/// Selects a stable worker partition for a Discord guild ID.
fn worker_index(guild_id: &str, worker_count: usize) -> usize {
    let hash = guild_id.bytes().fold(0u64, |hash, byte| {
        hash.wrapping_mul(1099511628211).wrapping_add(byte as u64)
    });

    hash as usize % worker_count
}

/// Reads a positive integer tuning value from the process environment.
fn environment_usize(name: &str) -> Option<usize> {
    env::var(name).ok()?.parse().ok()
}

/// Returns wall-clock Unix time in milliseconds for cross-process request deadlines.
fn unix_time_millis() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |duration| duration.as_secs_f64() * 1_000.0)
}

/// Listens on a filesystem Unix socket and removes only a stale socket at the configured path.
#[cfg(unix)]
async fn listen(dispatcher: Dispatcher) -> io::Result<()> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use tokio::net::UnixListener;

    let path =
        env::var("AUTOMOD_SOCKET").unwrap_or_else(|_| "/run/repaint/automod.sock".to_owned());
    let path = std::path::Path::new(&path);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if let Ok(metadata) = std::fs::symlink_metadata(path) {
        if !metadata.file_type().is_socket() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "the automod socket path is occupied by a non-socket file",
            ));
        }

        std::fs::remove_file(path)?;
    }

    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))?;
    eprintln!("Listening on {}.", path.display());

    loop {
        let (stream, _) = listener.accept().await?;
        let dispatcher = dispatcher.clone();
        tokio::spawn(async move {
            if let Err(error) = handle_connection(stream, dispatcher).await {
                eprintln!("Automod client disconnected with an error: {error}");
            }
        });
    }
}

/// Listens on a Windows named pipe with one server instance per connected client.
#[cfg(windows)]
async fn listen(dispatcher: Dispatcher) -> io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let path =
        env::var("AUTOMOD_SOCKET").unwrap_or_else(|_| r"\\.\pipe\repaint-automod".to_owned());
    eprintln!("Listening on {path}.");

    loop {
        let server = ServerOptions::new().create(&path)?;
        server.connect().await?;
        let dispatcher = dispatcher.clone();
        tokio::spawn(async move {
            if let Err(error) = handle_connection(server, dispatcher).await {
                eprintln!("Automod client disconnected with an error: {error}");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message() -> AutomodMessageInput {
        AutomodMessageInput {
            content: "blocked".to_owned(),
            author_id: "100000000000000001".to_owned(),
            guild_id: "100000000000000002".to_owned(),
            channel_id: "100000000000000003".to_owned(),
            parent_channel_id: None,
            role_ids: Vec::new(),
            administrator: false,
            author_bot: false,
            webhook: false,
            mention_count: 0,
            role_mention_count: 0,
            mention_everyone: false,
            attachment_count: 0,
            embed_count: 0,
            timestamp: 1.0,
            is_edit: false,
        }
    }

    #[test]
    fn decodes_the_compact_inspection_payload() {
        let payload =
            rmp_serde::to_vec(&("100000000000000002", "revision", 2.0, message())).unwrap();
        let (responses, _) = mpsc::channel(128);
        let job = decode_job(OP_INSPECT, 7, &payload, responses).unwrap();

        let Job::Inspect {
            guild_id,
            revision,
            request_id,
            message,
            ..
        } = job
        else {
            panic!("inspection payload decoded as the wrong operation");
        };

        assert_eq!(guild_id, "100000000000000002");
        assert_eq!(revision, "revision");
        assert_eq!(request_id, 7);
        assert_eq!(message.content, "blocked");
    }

    #[test]
    fn keeps_each_guild_on_one_worker() {
        let first = worker_index("100000000000000001", 8);

        for _ in 0..100 {
            assert_eq!(worker_index("100000000000000001", 8), first);
        }
    }

    #[test]
    fn serializes_stats_as_the_positional_client_contract() {
        let snapshot: ServiceStatsSnapshot = (4, 2, 1, 0, 3, 8, 1_024, vec![0, 1]);
        let payload = rmp_serde::to_vec(&snapshot).unwrap();
        let decoded: ServiceStatsSnapshot = rmp_serde::from_slice(&payload).unwrap();

        assert_eq!(decoded, snapshot);
    }

    #[tokio::test]
    async fn returns_stats_over_the_service_protocol() {
        let dispatcher = Dispatcher::new(2, 16);
        let (responses, mut response_receiver) = mpsc::channel(128);

        assert!(dispatcher.dispatch(
            "100000000000000002",
            Job::Upsert {
                guild_id: "100000000000000002".to_owned(),
                revision: "revision".to_owned(),
                config: r#"{"enabled":true,"rules":[]}"#.to_owned(),
                request_id: 1,
                responses: responses.clone(),
            },
        ));
        response_receiver.recv().await.unwrap();

        assert!(dispatcher.dispatch(
            "100000000000000002",
            Job::Inspect {
                guild_id: "100000000000000002".to_owned(),
                revision: "revision".to_owned(),
                deadline: unix_time_millis() + 1_000.0,
                message: message(),
                request_id: 2,
                responses,
            },
        ));
        response_receiver.recv().await.unwrap();

        let (mut client, server) = tokio::io::duplex(4_096);
        let service = tokio::spawn(handle_connection(server, dispatcher));
        let request = encode_frame(OP_STATS, 42, &()).unwrap();

        client.write_all(&request).await.unwrap();

        let size = client.read_u32().await.unwrap() as usize;
        let mut frame = vec![0; size];
        client.read_exact(&mut frame).await.unwrap();

        assert_eq!(frame[0], RESPONSE_STATS);
        assert_eq!(u32::from_be_bytes(frame[1..5].try_into().unwrap()), 42);

        let snapshot: ServiceStatsSnapshot = rmp_serde::from_slice(&frame[5..]).unwrap();
        assert_eq!(snapshot.0, 1);
        assert_eq!(snapshot.4, 1);
        assert_eq!(snapshot.5, 2);
        assert_eq!(snapshot.6, 16);
        assert_eq!(snapshot.7, vec![0, 0]);

        drop(client);
        service.await.unwrap().unwrap();
    }
}
