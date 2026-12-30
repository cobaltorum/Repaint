//! Repaint's media service: buffers transcript attachments into R2, trimming files over a
//! server's limit, and reads media into frames for AI Auto Moderation over a local socket.
//!
//! Every decode of an uploaded file runs in a sandboxed child process, either ffmpeg or this binary
//! started again with `--decode` or `--shrink`.

mod fetch;
mod formats;
mod frames;
mod gateway;
mod ingest;
mod log;
mod r2;
mod sandbox;
mod server;
mod tcp;
mod trim;

use std::{env, io, path::PathBuf, process::ExitCode, sync::Arc, time::Duration};

use tokio::sync::{Semaphore, mpsc, watch};

use fetch::Fetcher;
use frames::FrameDeps;
use ingest::{DiskBudget, GuildSettings, Ingest, Queue};
use log::{error, info, warning};
use r2::R2;
use server::Context;

/// How long shutting down may take before the process exits anyway.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(15);

/// How many messages with attachments may wait for their server's settings.
const INTAKE_CAPACITY: usize = 4_096;

/// The service's settings, read from the environment.
struct Settings {
    redis_url: String,
    namespace: String,
    shard_count: u32,
    r2: Option<R2>,
    media_concurrency: usize,
    trim_concurrency: usize,
    frame_concurrency: usize,
    queue_size: usize,
    disk_bytes: u64,
}

impl Settings {
    fn read() -> Result<Self, String> {
        let redis_url =
            env::var("GATEWAY_REDIS_URL").map_err(|_| "Set GATEWAY_REDIS_URL.".to_owned())?;
        let namespace = env::var("GATEWAY_NAMESPACE")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "repaint".to_owned());

        let is_valid_namespace = namespace.len() <= 128
            && namespace
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b":_-".contains(&byte));
        if !is_valid_namespace {
            return Err(
                "GATEWAY_NAMESPACE may only hold letters, digits, ':', '_', and '-'.".to_owned(),
            );
        }

        Ok(Self {
            redis_url,
            namespace,
            shard_count: number("SHARD_COUNT", 1, 1, 65_535)? as u32,
            r2: read_r2()?,
            media_concurrency: number("MEDIA_CONCURRENCY", 4, 1, 64)? as usize,
            trim_concurrency: number("TRIM_CONCURRENCY", 1, 1, 16)? as usize,
            frame_concurrency: number("FRAME_CONCURRENCY", 4, 1, 64)? as usize,
            queue_size: number("MEDIA_QUEUE_SIZE", 1_000, 1, 100_000)? as usize,
            disk_bytes: number(
                "MEDIA_DISK_BYTES",
                2 * 1024 * 1024 * 1024,
                256 * 1024 * 1024,
                1 << 40,
            )?,
        })
    }
}

/// Reads the R2 bucket's settings: all four variables, or none to only read frames.
fn read_r2() -> Result<Option<R2>, String> {
    let names = [
        "R2_ACCOUNT_ID",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "R2_BUCKET",
    ];
    let values: Vec<Option<String>> = names
        .iter()
        .map(|name| env::var(name).ok().filter(|value| !value.is_empty()))
        .collect();

    match values.as_slice() {
        [Some(account), Some(key), Some(secret), Some(bucket)] => {
            R2::new(account, key, secret, bucket).map(Some)
        }
        [None, None, None, None] => Ok(None),
        _ => Err(format!(
            "Set all of {} to buffer transcript media, or none of them.",
            names.join(", ")
        )),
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

/// Loads the `.env` file in this service's folder. Variables already set in the environment win,
/// so Compose and the shell can still override it. A missing file is fine.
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

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();

    // The service runs itself as a sandboxed child to decode untrusted pictures.
    match args.first().map(String::as_str) {
        Some("--decode") => return frames::decode_main(&args[1..]),
        Some("--shrink") => return trim::shrink_main(&args[1..]),
        _ => {}
    }

    // Load the file before the runtime starts its threads, since setting variables isn't safe
    // while other threads might read them.
    let started = load_env_file().and_then(|()| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?
            .block_on(run())
    });

    match started {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            error!("The media service stopped: {failure}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> io::Result<()> {
    let settings = Settings::read().map_err(io::Error::other)?;
    let client = redis::Client::open(settings.redis_url.as_str()).map_err(io::Error::other)?;
    let worker = env::current_exe()?;
    let (stop, stopping) = watch::channel(false);
    let deps = FrameDeps {
        fetcher: Fetcher::new(),
        limit: Arc::new(Semaphore::new(settings.frame_concurrency)),
        worker: worker.clone(),
    };

    info!(
        "Repaint media service starting: {} at once, Redis at {}, namespace {}, {}.",
        log::plural(
            settings.frame_concurrency as u64,
            "frame read",
            "frame reads"
        ),
        client.get_connection_info().addr(),
        settings.namespace,
        if settings.r2.is_some() {
            format!(
                "buffering transcript media from {} with {} and {} at once and {} of disk",
                log::plural(u64::from(settings.shard_count), "shard", "shards"),
                log::plural(settings.media_concurrency as u64, "upload", "uploads"),
                log::plural(settings.trim_concurrency as u64, "trim", "trims"),
                log::bytes(settings.disk_bytes as i64)
            )
        } else {
            "not buffering transcript media because the R2 variables aren't set".to_owned()
        }
    );

    let mut tasks = Vec::new();

    if let Some(r2) = settings.r2 {
        let ingest = Arc::new(Ingest::new(
            Queue::new(settings.queue_size),
            GuildSettings::new(client.clone(), settings.namespace.clone()),
            r2,
            DiskBudget::new(settings.disk_bytes),
            settings.trim_concurrency,
            worker,
        ));
        let (found, intake) = mpsc::channel(INTAKE_CAPACITY);

        tasks.push(tokio::spawn(ingest.clone().intake(intake)));
        tasks.push(tokio::spawn(ingest.clone().report_skips(stopping.clone())));
        for _ in 0..settings.media_concurrency {
            tasks.push(tokio::spawn(ingest.clone().work(stopping.clone())));
        }
        for shard_id in 0..settings.shard_count {
            tasks.push(tokio::spawn(gateway::read_shard(
                client.clone(),
                settings.namespace.clone(),
                shard_id,
                found.clone(),
                stopping.clone(),
            )));
        }
    }

    let context = Context::new(deps, settings.frame_concurrency);

    tokio::select! {
        result = listen_for_bot(context) => {
            result?;
        }
        () = shutdown_signal() => info!("Stopping: finishing the uploads in progress."),
    }

    let _ = stop.send(true);
    let finished =
        tokio::time::timeout(SHUTDOWN_TIMEOUT, futures_util::future::join_all(tasks)).await;

    if finished.is_err() {
        warning!("Stopped before every upload finished; their attachments keep Discord's links.");
    }

    info!("The media service stopped.");
    Ok(())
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

/// The socket path the core connects to.
fn socket_path() -> PathBuf {
    let default = if cfg!(windows) {
        r"\\.\pipe\repaint-media"
    } else {
        "/run/repaint/media.sock"
    };

    PathBuf::from(
        env::var("MEDIA_SOCKET")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| default.to_owned()),
    )
}

/// Listens for the core over TCP when MEDIA_TCP is set, otherwise on the local socket.
async fn listen_for_bot(context: Context) -> io::Result<()> {
    match env::var("MEDIA_TCP") {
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

    let path = socket_path();

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if let Ok(metadata) = std::fs::symlink_metadata(&path) {
        if !metadata.file_type().is_socket() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "the media socket path is occupied by a file that isn't a socket",
            ));
        }

        std::fs::remove_file(&path)?;
    }

    let listener = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o660))?;
    info!("Listening for the core on {}.", path.display());

    loop {
        let (stream, _) = listener.accept().await?;
        tokio::spawn(server::serve(stream, context.clone()));
    }
}

#[cfg(windows)]
async fn listen(context: Context) -> io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let path = socket_path();
    info!("Listening for the core on {}.", path.display());

    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&path)?;

    loop {
        server.connect().await?;
        let connected = server;
        // Create the next instance before serving this one, so a client never finds no pipe.
        server = ServerOptions::new().create(&path)?;

        tokio::spawn(server::serve(connected, context.clone()));
    }
}
