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
mod sandbox;
mod server;
mod trim;

use std::{env, io, process::ExitCode, sync::Arc, time::Duration};

use tokio::sync::{Semaphore, mpsc, watch};

use fetch::Fetcher;
use frames::FrameDeps;
use ingest::{DiskBudget, GuildSettings, Ingest, Queue};
use repaint_service::{
    Address,
    environment::{self, namespace, number},
    error, info, listen, log, shutdown_signal, warning,
};
use repaint_storage::R2;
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

        Ok(Self {
            redis_url,
            namespace: namespace()?,
            shard_count: number("SHARD_COUNT", 1, 1, 65_535)? as u32,
            r2: R2::from_environment()?,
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
    let started = environment::load_file(env!("CARGO_MANIFEST_DIR")).and_then(|()| {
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
        let bucket = r2.clone();
        tasks.push(tokio::spawn(async move {
            if let Err(error) = bucket.expire_buffer().await {
                warning!("Couldn't have R2 empty the media buffer after a day: {error}.");
            }
        }));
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
        result = listen(Address::read("media"), move |stream| server::serve(stream, context.clone())) => {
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
