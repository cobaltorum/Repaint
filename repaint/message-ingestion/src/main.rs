//! Repaint's message store: reads messages from the gateway relay's Redis streams into one SQLite
//! file per shard, and answers the bot's lookups over a local socket.

mod gateway;
mod ingest;
mod log;
mod server;
mod store;
mod tcp;
mod workers;

use std::{env, io, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::watch;

use ingest::{Barrier, Progress, Reader, RedisHead, behind};
use log::{Stats, info, warning};
use server::Context;
use workers::Store;

/// The service's settings, read from the environment.
struct Settings {
    redis_url: String,
    namespace: String,
    shard_count: u32,
    directory: PathBuf,
    worker_count: usize,
    batch_size: usize,
    read_barrier: Duration,
    queue_capacity: usize,
    /// How often the summary is logged; zero turns it off.
    summary_interval: Duration,
}

impl Settings {
    fn read() -> Result<Self, String> {
        let redis_url =
            env::var("GATEWAY_REDIS_URL").map_err(|_| "Set GATEWAY_REDIS_URL.".to_owned())?;
        let shard_count = number("SHARD_COUNT", 1, 1, 65_535)? as u32;

        Ok(Self {
            redis_url,
            namespace: env::var("GATEWAY_NAMESPACE").unwrap_or_else(|_| "repaint".to_owned()),
            shard_count,
            directory: PathBuf::from(
                env::var("MESSAGES_DIRECTORY").unwrap_or_else(|_| "data/messages".to_owned()),
            ),
            worker_count: number("MESSAGES_WORKERS", u64::from(shard_count.min(4)), 1, 64)?
                as usize,
            batch_size: number("MESSAGES_BATCH_SIZE", 500, 1, 5_000)? as usize,
            read_barrier: Duration::from_millis(number(
                "MESSAGES_READ_BARRIER_MS",
                1_000,
                0,
                10_000,
            )?),
            queue_capacity: number("MESSAGES_QUEUE_CAPACITY", 4_096, 1, 1_000_000)? as usize,
            summary_interval: Duration::from_secs(number(
                "MESSAGES_LOG_INTERVAL_SECONDS",
                300,
                0,
                86_400,
            )?),
        })
    }
}

/// Reads a whole-number setting within bounds, or its default when it's unset or empty.
fn number(name: &str, default: u64, minimum: u64, maximum: u64) -> Result<u64, String> {
    let Some(value) = env::var(name).ok().filter(|value| !value.trim().is_empty()) else {
        return Ok(default);
    };

    value
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|value| (minimum..=maximum).contains(value))
        .ok_or_else(|| format!("{name} must be a whole number from {minimum} to {maximum}."))
}

/// Loads the `.env` file in this service's folder, like the TypeScript services do. Variables
/// already set in the environment win, so Compose and the shell can still override it.
///
/// A missing file is fine: Docker images have none and get their settings from Compose.
fn load_env_file() -> io::Result<()> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(".env");

    match dotenvy::from_path(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.not_found() => Ok(()),
        Err(error) => Err(io::Error::other(format!(
            "Could not read {}: {error}",
            path.display()
        ))),
    }
}

fn main() -> io::Result<()> {
    // Load the file before the runtime starts its threads, since setting variables isn't safe
    // while other threads might read them.
    load_env_file()?;

    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> io::Result<()> {
    let settings = Settings::read().map_err(io::Error::other)?;
    let layout = settings
        .directory
        .join(format!("shards-{}", settings.shard_count));

    std::fs::create_dir_all(&layout)?;

    let client = redis::Client::open(settings.redis_url.as_str()).map_err(io::Error::other)?;

    let store = Store::start(
        layout,
        settings.shard_count,
        settings.worker_count,
        settings.queue_capacity,
    );
    let progress = Progress::new(settings.shard_count);
    let stats = Arc::new(Stats::default());
    let (stop, stopping) = watch::channel(false);
    let address = client.get_connection_info().addr();
    let tls = if matches!(address, redis::ConnectionAddr::TcpTls { .. }) {
        " over TLS"
    } else {
        ""
    };

    info!(
        "Repaint message store starting: {}, {}, files in {}, Redis at {address}{tls}, namespace {}, lookups wait up to {} for the stream.",
        log::plural(u64::from(settings.shard_count), "shard", "shards"),
        log::plural(
            store.worker_count() as u64,
            "SQLite thread",
            "SQLite threads"
        ),
        settings
            .directory
            .join(format!("shards-{}", settings.shard_count))
            .display(),
        settings.namespace,
        log::duration(settings.read_barrier)
    );

    let readers: Vec<_> = (0..settings.shard_count)
        .map(|shard_id| {
            tokio::spawn(
                Reader {
                    client: client.clone(),
                    namespace: settings.namespace.clone(),
                    shard_id,
                    batch_size: settings.batch_size,
                    store: store.clone(),
                    progress: progress.clone(),
                    stats: Arc::clone(&stats),
                    stopping: stopping.clone(),
                }
                .run(),
            )
        })
        .collect();

    let context = Context {
        store: store.clone(),
        barrier: Barrier::new(
            Arc::new(RedisHead::new(client.clone(), settings.namespace.clone())),
            progress,
            settings.read_barrier,
            Arc::clone(&stats),
        ),
        stats: Arc::clone(&stats),
        directory: settings.directory.clone(),
    };

    if !settings.summary_interval.is_zero() {
        tokio::spawn(summarize(
            context.clone(),
            settings.shard_count,
            settings.summary_interval,
        ));
    }

    tokio::select! {
        result = listen_for_bot(context) => {
            if let Err(error) = &result {
                log::error!("The socket stopped accepting bots ({error}); shutting down.");
            }
            result?
        }
        _ = shutdown_signal() => info!("Stopping: finishing the batches being written."),
    }

    // Readers finish the batch they're writing, so each file's cursor covers what it stored.
    let _ = stop.send(true);
    for reader in readers {
        let _ = reader.await;
    }

    store.close().await;
    info!("Repaint message store stopped.");
    Ok(())
}

/// How far behind its stream a shard may be before the summary names it.
const LAG_WARNING: Duration = Duration::from_secs(10);

/// Logs what happened since the last summary, and which shards are behind their streams.
///
/// A quiet summary is logged as information. One with failures, timeouts, lagging shards, or no
/// bot connected is logged as a warning, so it stands out.
async fn summarize(context: Context, shard_count: u32, interval: Duration) {
    let mut ticker = tokio::time::interval(interval);

    // The first tick fires straight away.
    ticker.tick().await;

    loop {
        ticker.tick().await;

        let summary = context.stats.take();
        let mut line = summary.describe(interval);
        let mut has_problems = summary.has_problems();
        let mut lagging = Vec::new();
        let mut head_error = None;

        for shard_id in 0..shard_count {
            match context.barrier.head(shard_id).await {
                Ok(Some(head)) => {
                    let applied = context.barrier.progress.applied(shard_id);
                    let lag = behind(applied).saturating_sub(behind(head));

                    if applied < head && lag >= LAG_WARNING {
                        lagging.push(format!("shard {shard_id} is {} behind", log::duration(lag)));
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    head_error = Some(error);
                    break;
                }
            }
        }

        if let Some(error) = head_error {
            has_problems = true;
            line.push_str(&format!(
                " Couldn't check whether shards are behind: {error}."
            ));
        } else if lagging.is_empty() {
            line.push_str(" Every shard is caught up with its stream.");
        } else {
            has_problems = true;
            line.push_str(&format!(" Behind their streams: {}.", lagging.join(", ")));
        }

        if has_problems {
            warning!("{line}");
        } else {
            info!("{line}");
        }
    }
}

/// Waits for Ctrl+C or, on Unix, SIGTERM.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};

        let mut terminate = signal(SignalKind::terminate()).expect("failed to listen for SIGTERM");

        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }

    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

/// Listens for the bot over TCP when MESSAGES_TCP is set, otherwise on the local socket.
async fn listen_for_bot(context: Context) -> io::Result<()> {
    match env::var("MESSAGES_TCP") {
        Ok(address) if !address.is_empty() => {
            tcp::listen(&address, move |stream| {
                server::serve(stream, context.clone())
            })
            .await
        }
        _ => listen(context).await,
    }
}

#[cfg(unix)]
async fn listen(context: Context) -> io::Result<()> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use tokio::net::UnixListener;

    let path =
        env::var("MESSAGES_SOCKET").unwrap_or_else(|_| "/run/repaint/messages.sock".to_owned());
    let path = std::path::Path::new(&path);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if let Ok(metadata) = std::fs::symlink_metadata(path) {
        if !metadata.file_type().is_socket() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "the message store socket path is occupied by a non-socket file",
            ));
        }

        std::fs::remove_file(path)?;
    }

    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))?;
    info!("Listening for the bot on {}.", path.display());

    loop {
        let (stream, _) = listener.accept().await?;
        let context = context.clone();

        tokio::spawn(server::serve(stream, context));
    }
}

#[cfg(windows)]
async fn listen(context: Context) -> io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let path =
        env::var("MESSAGES_SOCKET").unwrap_or_else(|_| r"\\.\pipe\repaint-messages".to_owned());
    info!("Listening for the bot on {path}.");

    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&path)?;

    loop {
        server.connect().await?;
        let connected = server;
        // Create the next instance before serving this one, so a client never finds no pipe.
        server = ServerOptions::new().create(&path)?;
        let context = context.clone();

        tokio::spawn(server::serve(connected, context));
    }
}
