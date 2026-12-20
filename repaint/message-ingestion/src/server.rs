//! The bot's socket: framing, request decoding, and the handlers that run them.
//!
//! Frames use the automod service's layout: a 4-byte big-endian length, then a 1-byte opcode, a
//! 4-byte request ID, and a MessagePack payload. Replies use the request's opcode plus 128.

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant, SystemTime},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, oneshot},
};

use crate::{
    gateway::{NewMessage, parse_snowflake},
    ingest::Barrier,
    log::{self, LINES_PER_INTERVAL, Stats, info, warning},
    store::{AuthorSearch, CLEANUP_CHUNK_SIZE, ChannelSearch, EXPIRY_CHUNK_SIZE, StoredMessage},
    workers::{Store, StoreError, WorkerState},
};

/// The protocol version the bot checks when it connects.
pub const PROTOCOL_VERSION: u8 = 1;

const OP_PING: u8 = 1;
const OP_INSERT: u8 = 2;
const OP_GET: u8 = 3;
const OP_RECENT_BY_AUTHOR: u8 = 4;
const OP_SEARCH_BY_AUTHOR: u8 = 5;
const OP_UPDATE_CONTENT: u8 = 6;
const OP_MARK_DELETED: u8 = 7;
const OP_DELETE_EXPIRED: u8 = 8;
const OP_USAGE: u8 = 9;
const OP_CLEANUP: u8 = 10;
const OP_SET_FULL: u8 = 11;
const OP_TAKE_ACTIVE_GUILDS: u8 = 12;
const OP_SEARCH_CHANNEL: u8 = 13;

/// Replies use the request's opcode plus this.
const RESPONSE_OFFSET: u8 = 128;
const RESPONSE_ERROR: u8 = 255;

const ERROR_INVALID_REQUEST: u16 = 1;
const ERROR_OVERLOADED: u16 = 3;
const ERROR_INTERNAL: u16 = 4;

/// The largest frame either side sends.
const MAXIMUM_FRAME_SIZE: usize = 32 * 1024 * 1024;

/// The most IDs, messages, or guilds one request may name.
const MAXIMUM_ITEMS: usize = 10_000;

/// The most rows a search or lookup may return.
const MAXIMUM_LIMIT: u32 = 1_000;

/// What every handler needs.
#[derive(Clone)]
pub struct Context {
    pub store: Store,
    pub barrier: Barrier,
    pub stats: Arc<Stats>,
    /// The folder holding one layout folder per shard count.
    pub directory: PathBuf,
}

/// Where a handler sends its reply frame.
type Responses = mpsc::Sender<Vec<u8>>;

/// A handler's failure, sent back as an error frame.
struct Failure {
    code: u16,
    message: String,
}

impl Failure {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: ERROR_INVALID_REQUEST,
            message: message.into(),
        }
    }
}

impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Overloaded => Self {
                code: ERROR_OVERLOADED,
                message: "The message store queue is full.".to_owned(),
            },
            StoreError::Failed(message) => Self {
                code: ERROR_INTERNAL,
                message,
            },
        }
    }
}

/// A message the bot sends to store, as a positional array.
#[derive(Deserialize)]
struct InsertMessage(
    String,
    String,
    String,
    String,
    Option<String>,
    i64,
    Option<String>,
    String,
    String,
    String,
    Option<String>,
    bool,
);

/// What a storage cleanup removed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CleanupResult {
    deleted_count: usize,
    freed_bytes: i64,
    remaining_bytes: i64,
    is_target_reached: bool,
}

/// Serves one bot connection, logging when it opens and closes.
pub async fn serve<Stream>(stream: Stream, context: Context)
where
    Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let connections = &context.stats.connections;
    let open = connections.fetch_add(1, Ordering::Relaxed) + 1;

    info!("A bot connected ({open} open).");

    let result = handle_connection(stream, context.clone()).await;
    let open = context.stats.connections.fetch_sub(1, Ordering::Relaxed) - 1;

    match result {
        Ok(()) => info!("A bot disconnected ({open} open)."),
        Err(error) => warning!("A bot connection closed with an error ({error}); {open} open."),
    }
}

/// Serves one connection until the bot closes it.
///
/// Each request is queued on its shard's thread before the next frame is read, so requests from
/// one connection that touch the same shard run in the order they were sent.
pub async fn handle_connection<Stream>(stream: Stream, context: Context) -> io::Result<()>
where
    Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (responses, mut frames) = mpsc::channel::<Vec<u8>>(1_024);
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = frames.recv().await {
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
                "received an invalid message store frame size",
            ));
        }

        let mut frame = vec![0; size];
        reader.read_exact(&mut frame).await?;

        let opcode = frame[0];
        let request_id =
            u32::from_be_bytes(frame[1..5].try_into().expect("the frame has a request ID"));

        let call = Call {
            context: &context,
            responses: &responses,
            opcode,
            request_id,
            received: Instant::now(),
        };

        handle(&call, &frame[5..]);
    }

    drop(responses);
    writer_task.await.map_err(io::Error::other)??;
    Ok(())
}

/// One request being answered.
struct Call<'a> {
    context: &'a Context,
    responses: &'a Responses,
    opcode: u8,
    request_id: u32,
    /// When its frame was read, for timing it.
    received: Instant,
}

/// Queues one request's first step and spawns the rest.
fn handle(call: &Call<'_>, payload: &[u8]) {
    let context = call.context;

    macro_rules! decode {
        ($type:ty) => {
            match decode::<$type>(payload) {
                Ok(request) => request,
                Err(failure) => return reply_error(call, failure),
            }
        };
    }

    match call.opcode {
        OP_PING => reply(call, Ok((PROTOCOL_VERSION,))),
        OP_INSERT => {
            let (messages,) = decode!((Vec<InsertMessage>,));
            spawn_reply(call, insert(context, messages));
        }
        OP_GET => {
            let (guild_id, message_ids) = decode!((String, Vec<String>));
            spawn_reply(call, get(context, guild_id, message_ids));
        }
        OP_RECENT_BY_AUTHOR => {
            let request = decode!((String, String, String, u32));
            spawn_reply(call, recent_by_author(context, request));
        }
        OP_SEARCH_BY_AUTHOR => {
            let request = decode!((
                String,
                Vec<String>,
                Vec<String>,
                Option<String>,
                Option<String>,
                u32
            ));
            spawn_reply(call, search_by_author(context, request));
        }
        OP_UPDATE_CONTENT => {
            let request = decode!((String, String, String));
            spawn_reply(call, update_content(context, request));
        }
        OP_MARK_DELETED => {
            let (guild_id, message_ids) = decode!((String, Vec<String>));
            spawn_reply(call, mark_deleted(context, guild_id, message_ids));
        }
        OP_DELETE_EXPIRED => {
            let (shard_ids, passes) = decode!((Vec<u32>, Vec<(i64, Vec<String>)>));
            spawn_reply(call, delete_expired(context, shard_ids, passes));
        }
        OP_USAGE => {
            let (guild_ids,) = decode!((Vec<String>,));
            spawn_reply(call, usage(context, guild_ids));
        }
        OP_CLEANUP => {
            let request = decode!((String, i64, Option<i64>, bool));
            spawn_reply(call, cleanup(context, request));
        }
        OP_SET_FULL => {
            let (guild_id, is_full, at) = decode!((String, bool, i64));
            spawn_reply(call, set_full(context, guild_id, is_full, at));
        }
        OP_TAKE_ACTIVE_GUILDS => {
            let (shard_ids,) = decode!((Vec<u32>,));
            spawn_reply(call, take_active_guilds(context, shard_ids));
        }
        OP_SEARCH_CHANNEL => {
            let request = decode!((String, String, Option<String>, Option<String>, String, u32));
            spawn_reply(call, search_channel(context, request));
        }
        opcode => reply_error(call, Failure::invalid(format!("Unknown opcode {opcode}."))),
    }
}

/// Inserts messages the bot fetched, grouped by shard.
fn insert(
    context: &Context,
    messages: Vec<InsertMessage>,
) -> Result<impl Future<Output = Result<usize, Failure>> + use<>, Failure> {
    limit(messages.len())?;

    let mut shards: HashMap<u32, Vec<NewMessage>> = HashMap::new();

    for message in messages {
        let InsertMessage(
            id,
            guild_id,
            author_id,
            channel_id,
            sticker_id,
            created_at,
            reference_id,
            attachment_urls,
            embeds,
            components,
            content,
            deleted,
        ) = message;
        let guild_id = snowflake(&guild_id)?;

        shards
            .entry(context.store.shard_of(guild_id))
            .or_default()
            .push(NewMessage {
                id: snowflake(&id)?,
                guild_id,
                author_id: snowflake(&author_id)?,
                channel_id: snowflake(&channel_id)?,
                sticker_id: sticker_id.as_deref().map(snowflake).transpose()?,
                created_at,
                reference_id: reference_id.as_deref().map(snowflake).transpose()?,
                attachment_urls,
                embeds,
                components,
                content,
                deleted,
                format: 0,
                // shortcut: the bot doesn't send this for messages it fetched itself (purge history),
                // so they count as people's; send it from the bot if bots' purged messages show up.
                author_bot: false,
            });
    }

    let replies: Vec<_> = shards
        .into_iter()
        .map(|(shard_id, messages)| {
            context
                .store
                .submit(shard_id, move |database| database.insert(&messages))
        })
        .collect();

    let stats = Arc::clone(&context.stats);

    Ok(async move {
        let mut inserted = 0;
        for reply in replies {
            inserted += reply.await?;
        }
        Stats::add(&stats.bot_messages, inserted as u64);
        Ok(inserted)
    })
}

/// Gets messages by ID. When some are missing, waits for the stream once and looks again.
fn get(
    context: &Context,
    guild_id: String,
    message_ids: Vec<String>,
) -> Result<impl Future<Output = Result<Vec<StoredMessage>, Failure>> + use<>, Failure> {
    limit(message_ids.len())?;

    let guild_id = snowflake(&guild_id)?;
    let message_ids = message_ids
        .iter()
        .map(|id| snowflake(id))
        .collect::<Result<Vec<_>, _>>()?;
    let shard_id = context.store.shard_of(guild_id);
    let requested = message_ids.clone();
    let first = context
        .store
        .submit(shard_id, move |database| database.get(guild_id, &requested));
    let context = context.clone();

    Ok(async move {
        let mut found = first.await?;
        if found.len() == message_ids.len() {
            return Ok(found);
        }

        let missing: Vec<i64> = message_ids
            .into_iter()
            .filter(|id| !found.iter().any(|message| message.id == id.to_string()))
            .collect();

        context.barrier.wait(shard_id).await;
        found.extend(
            context
                .store
                .submit(shard_id, move |database| database.get(guild_id, &missing))
                .await?,
        );

        Ok(found)
    })
}

/// Gets an author's newest non-deleted messages in a channel, after the stream catches up.
fn recent_by_author(
    context: &Context,
    (guild_id, channel_id, author_id, limit): (String, String, String, u32),
) -> Result<impl Future<Output = Result<Vec<StoredMessage>, Failure>> + use<>, Failure> {
    let guild_id = snowflake(&guild_id)?;
    let channel_id = snowflake(&channel_id)?;
    let author_id = snowflake(&author_id)?;
    let limit = limit.min(MAXIMUM_LIMIT);
    let shard_id = context.store.shard_of(guild_id);
    let context = context.clone();

    Ok(async move {
        context.barrier.wait(shard_id).await;

        Ok(context
            .store
            .submit(shard_id, move |database| {
                database.recent_by_author(guild_id, channel_id, author_id, limit)
            })
            .await?)
    })
}

/// The most authors or channels one search may name. Each author is its own query.
const MAXIMUM_SEARCH_FILTERS: usize = 25;

/// Gets one page of some authors' messages, optionally in some channels, after the stream catches
/// up.
fn search_by_author(
    context: &Context,
    (guild_id, author_ids, channel_ids, before_id, after_id, limit): (
        String,
        Vec<String>,
        Vec<String>,
        Option<String>,
        Option<String>,
        u32,
    ),
) -> Result<impl Future<Output = Result<Vec<StoredMessage>, Failure>> + use<>, Failure> {
    if author_ids.is_empty() {
        return Err(Failure::invalid("A search needs at least one author."));
    }
    if author_ids.len() > MAXIMUM_SEARCH_FILTERS || channel_ids.len() > MAXIMUM_SEARCH_FILTERS {
        return Err(Failure::invalid(format!(
            "A search may name at most {MAXIMUM_SEARCH_FILTERS} authors and {MAXIMUM_SEARCH_FILTERS} channels."
        )));
    }

    let parse_all = |ids: &[String]| {
        ids.iter()
            .map(|id| snowflake(id))
            .collect::<Result<Vec<_>, _>>()
    };
    let search = AuthorSearch {
        guild_id: snowflake(&guild_id)?,
        author_ids: parse_all(&author_ids)?,
        channel_ids: parse_all(&channel_ids)?,
        before_id: before_id.as_deref().map(snowflake).transpose()?,
        after_id: after_id.as_deref().map(snowflake).transpose()?,
        limit: limit.min(MAXIMUM_LIMIT),
    };
    let shard_id = context.store.shard_of(search.guild_id);
    let context = context.clone();

    Ok(async move {
        context.barrier.wait(shard_id).await;

        Ok(context
            .store
            .submit(shard_id, move |database| database.search_by_author(&search))
            .await?)
    })
}

/// Gets a channel's non-deleted messages, from one on or the newest, after the stream catches up.
fn search_channel(
    context: &Context,
    (guild_id, channel_id, author_id, from_id, before_id, limit): (
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        u32,
    ),
) -> Result<impl Future<Output = Result<Vec<StoredMessage>, Failure>> + use<>, Failure> {
    let search = ChannelSearch {
        guild_id: snowflake(&guild_id)?,
        channel_id: snowflake(&channel_id)?,
        author_id: author_id.as_deref().map(snowflake).transpose()?,
        from_id: from_id.as_deref().map(snowflake).transpose()?,
        before_id: snowflake(&before_id)?,
        limit: limit.min(MAXIMUM_LIMIT),
    };
    let shard_id = context.store.shard_of(search.guild_id);
    let context = context.clone();

    Ok(async move {
        context.barrier.wait(shard_id).await;

        Ok(context
            .store
            .submit(shard_id, move |database| database.search_channel(&search))
            .await?)
    })
}

/// Replaces a message's content. When it isn't stored yet, waits for the stream once and retries.
fn update_content(
    context: &Context,
    (guild_id, message_id, content): (String, String, String),
) -> Result<impl Future<Output = Result<(), Failure>> + use<>, Failure> {
    let guild_id = snowflake(&guild_id)?;
    let message_id = snowflake(&message_id)?;
    let shard_id = context.store.shard_of(guild_id);
    let retry = content.clone();
    let first = context.store.submit(shard_id, move |database| {
        database.update_content(guild_id, message_id, &content)
    });
    let context = context.clone();

    Ok(async move {
        if first.await? {
            return Ok(());
        }

        context.barrier.wait(shard_id).await;
        context
            .store
            .submit(shard_id, move |database| {
                database.update_content(guild_id, message_id, &retry)
            })
            .await?;

        Ok(())
    })
}

/// Marks messages as deleted. When some aren't stored yet, waits for the stream once and retries.
fn mark_deleted(
    context: &Context,
    guild_id: String,
    message_ids: Vec<String>,
) -> Result<impl Future<Output = Result<(), Failure>> + use<>, Failure> {
    limit(message_ids.len())?;

    let guild_id = snowflake(&guild_id)?;
    let message_ids = message_ids
        .iter()
        .map(|id| snowflake(id))
        .collect::<Result<Vec<_>, _>>()?;
    let shard_id = context.store.shard_of(guild_id);
    let first = context.store.submit(shard_id, move |database| {
        database.mark_deleted(guild_id, &message_ids)
    });
    let context = context.clone();

    Ok(async move {
        let missing = first.await?;
        if missing.is_empty() {
            return Ok(());
        }

        context.barrier.wait(shard_id).await;
        context
            .store
            .submit(shard_id, move |database| {
                database.mark_deleted(guild_id, &missing)
            })
            .await?;

        Ok(())
    })
}

/// One expiry pass: a cutoff and the guilds it skips.
type ExpiryPass = (i64, Vec<i64>);

/// Where a chunked expiry run is.
struct ExpiryRun {
    shard_ids: Vec<u32>,
    passes: std::sync::Arc<[ExpiryPass]>,
    shard_index: usize,
    pass_index: usize,
    removed: usize,
}

/// Removes expired messages from the given shards, one chunk at a time on each thread.
fn delete_expired(
    context: &Context,
    shard_ids: Vec<u32>,
    passes: Vec<(i64, Vec<String>)>,
) -> Result<impl Future<Output = Result<usize, Failure>> + use<>, Failure> {
    limit(shard_ids.len())?;
    limit(passes.len())?;

    let passes: std::sync::Arc<[ExpiryPass]> = passes
        .into_iter()
        .map(|(created_before, guild_ids)| {
            let guild_ids = guild_ids
                .iter()
                .map(|id| snowflake(id))
                .collect::<Result<_, _>>()?;
            Ok((created_before, guild_ids))
        })
        .collect::<Result<Vec<_>, Failure>>()?
        .into();
    let oldest_cutoff = passes
        .iter()
        .map(|(created_before, _)| *created_before)
        .min();

    let mut by_worker: HashMap<usize, Vec<u32>> = HashMap::new();
    for shard_id in shard_ids {
        if shard_id >= context.store.shard_count() {
            return Err(Failure::invalid(format!("Shard {shard_id} doesn't exist.")));
        }
        by_worker
            .entry(context.store.worker_of(shard_id))
            .or_default()
            .push(shard_id);
    }

    let replies: Vec<_> = by_worker
        .into_iter()
        .map(|(worker, shard_ids)| {
            let run = ExpiryRun {
                shard_ids,
                passes: std::sync::Arc::clone(&passes),
                shard_index: 0,
                pass_index: 0,
                removed: 0,
            };

            context
                .store
                .submit_to_worker(worker, move |state, reply| expire_step(state, run, reply))
        })
        .collect();

    let directory = context.directory.clone();
    let shard_count = context.store.shard_count();
    let started = Instant::now();

    Ok(async move {
        let mut removed = 0;
        for reply in replies {
            removed += reply.await?;
        }

        info!(
            "Removed {} in {}.",
            log::plural(removed as u64, "expired message", "expired messages"),
            log::duration(started.elapsed())
        );

        if let Some(oldest_cutoff) = oldest_cutoff {
            let _ = tokio::task::spawn_blocking(move || {
                remove_stale_layouts(&directory, shard_count, oldest_cutoff);
            })
            .await;
        }

        Ok(removed)
    })
}

/// Removes one chunk, then requeues the rest behind the lookups waiting on this thread.
fn expire_step(
    state: &mut WorkerState,
    mut run: ExpiryRun,
    reply: oneshot::Sender<Result<usize, String>>,
) {
    while run.shard_index < run.shard_ids.len() {
        let shard_id = run.shard_ids[run.shard_index];

        if run.pass_index >= run.passes.len() || !state.has_shard(shard_id) {
            run.shard_index += 1;
            run.pass_index = 0;
            continue;
        }

        let (created_before, kept) = &run.passes[run.pass_index];
        let result = state
            .shard(shard_id)
            .and_then(|database| database.delete_expired_chunk(*created_before, kept));

        let removed = match result {
            Ok(removed) => removed,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };

        run.removed += removed;
        if removed < EXPIRY_CHUNK_SIZE {
            run.pass_index += 1;
        }

        state.requeue(move |state| expire_step(state, run, reply));
        return;
    }

    let _ = reply.send(Ok(run.removed));
}

/// Removes the folders of earlier shard counts once none of their files were written to within
/// the retention period. A process still running an old count keeps its files fresh.
fn remove_stale_layouts(directory: &Path, shard_count: u32, created_before: i64) {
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

/// Gets each guild's usage, one request per shard.
fn usage(
    context: &Context,
    guild_ids: Vec<String>,
) -> Result<
    impl Future<Output = Result<HashMap<String, crate::store::Usage>, Failure>> + use<>,
    Failure,
> {
    limit(guild_ids.len())?;

    let mut shards: HashMap<u32, Vec<i64>> = HashMap::new();
    for guild_id in &guild_ids {
        let guild_id = snowflake(guild_id)?;
        shards
            .entry(context.store.shard_of(guild_id))
            .or_default()
            .push(guild_id);
    }

    let replies: Vec<_> = shards
        .into_iter()
        .map(|(shard_id, guild_ids)| {
            context.store.submit(shard_id, move |database| {
                guild_ids
                    .into_iter()
                    .map(|guild_id| Ok((guild_id.to_string(), database.usage(guild_id)?)))
                    .collect::<Result<Vec<_>, String>>()
            })
        })
        .collect();

    Ok(async move {
        let mut usage = HashMap::new();
        for reply in replies {
            usage.extend(reply.await?);
        }
        Ok(usage)
    })
}

/// Where a chunked cleanup is.
struct CleanupRun {
    shard_id: u32,
    guild_id: i64,
    target_bytes: i64,
    cutoffs: Vec<i64>,
    cutoff_index: usize,
    start_bytes: Option<i64>,
    bytes: i64,
    deleted_count: usize,
}

/// Removes a guild's oldest messages until its usage reaches a target, first within the age
/// range and then, when allowed, past it.
fn cleanup(
    context: &Context,
    (guild_id, target_bytes, created_before, should_bypass_overflow): (
        String,
        i64,
        Option<i64>,
        bool,
    ),
) -> Result<impl Future<Output = Result<CleanupResult, Failure>> + use<>, Failure> {
    let guild_id = snowflake(&guild_id)?;
    let shard_id = context.store.shard_of(guild_id);
    let mut cutoffs = vec![created_before.unwrap_or(i64::MAX)];

    if created_before.is_some() && should_bypass_overflow {
        cutoffs.push(i64::MAX);
    }

    let run = CleanupRun {
        shard_id,
        guild_id,
        target_bytes,
        cutoffs,
        cutoff_index: 0,
        start_bytes: None,
        bytes: 0,
        deleted_count: 0,
    };
    let reply =
        context
            .store
            .submit_to_worker(context.store.worker_of(shard_id), move |state, reply| {
                cleanup_step(state, run, reply);
            });

    let started = Instant::now();

    Ok(async move {
        let result = reply.await?;

        info!(
            "Cleaned up guild {guild_id}'s messages in {}: removed {} and freed {}; {} left{}.",
            log::duration(started.elapsed()),
            log::plural(result.deleted_count as u64, "message", "messages"),
            log::bytes(result.freed_bytes),
            log::bytes(result.remaining_bytes),
            if result.is_target_reached {
                ""
            } else {
                ", still above the cleanup target"
            }
        );

        Ok(result)
    })
}

/// Removes one chunk, then requeues the rest behind the lookups waiting on this thread.
fn cleanup_step(
    state: &mut WorkerState,
    mut run: CleanupRun,
    reply: oneshot::Sender<Result<CleanupResult, String>>,
) {
    let database = match state.shard(run.shard_id) {
        Ok(database) => database,
        Err(error) => {
            let _ = reply.send(Err(error));
            return;
        }
    };

    if run.start_bytes.is_none() {
        match database.usage(run.guild_id) {
            Ok(usage) => {
                run.start_bytes = Some(usage.bytes);
                run.bytes = usage.bytes;
            }
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        }
    }

    while run.cutoff_index < run.cutoffs.len() && run.bytes > run.target_bytes {
        let removed =
            match database.delete_oldest_chunk(run.guild_id, run.cutoffs[run.cutoff_index]) {
                Ok(removed) => removed,
                Err(error) => {
                    let _ = reply.send(Err(error));
                    return;
                }
            };

        if removed == 0 {
            run.cutoff_index += 1;
            continue;
        }

        run.deleted_count += removed;
        run.bytes = match database.usage(run.guild_id) {
            Ok(usage) => usage.bytes,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };

        // A partial chunk means nothing older is left under this cutoff.
        if removed < CLEANUP_CHUNK_SIZE {
            run.cutoff_index += 1;
        }

        state.requeue(move |state| cleanup_step(state, run, reply));
        return;
    }

    let start_bytes = run.start_bytes.unwrap_or(run.bytes);
    let _ = reply.send(Ok(CleanupResult {
        deleted_count: run.deleted_count,
        freed_bytes: (start_bytes - run.bytes).max(0),
        remaining_bytes: run.bytes,
        is_target_reached: run.bytes <= run.target_bytes,
    }));
}

/// Records that a guild's storage filled up or stopped being full.
fn set_full(
    context: &Context,
    guild_id: String,
    is_full: bool,
    at: i64,
) -> Result<impl Future<Output = Result<(), Failure>> + use<>, Failure> {
    let guild_id = snowflake(&guild_id)?;
    let reply = context
        .store
        .submit(context.store.shard_of(guild_id), move |database| {
            database.set_full(guild_id, is_full, at)
        });

    Ok(async move {
        reply.await?;

        if is_full {
            warning!(
                "Guild {guild_id}'s message storage is full, so its new messages aren't stored until cleanup or an upgrade frees space."
            );
        } else {
            info!(
                "Guild {guild_id}'s message storage has room again; its new messages are stored again."
            );
        }

        Ok(())
    })
}

/// Takes the guilds with new messages since the last call, and the full ones, from the given shards.
fn take_active_guilds(
    context: &Context,
    shard_ids: Vec<u32>,
) -> Result<impl Future<Output = Result<Vec<String>, Failure>> + use<>, Failure> {
    limit(shard_ids.len())?;

    if let Some(shard_id) = shard_ids
        .iter()
        .find(|shard_id| **shard_id >= context.store.shard_count())
    {
        return Err(Failure::invalid(format!("Shard {shard_id} doesn't exist.")));
    }

    let replies: Vec<_> = shard_ids
        .into_iter()
        .map(|shard_id| {
            context
                .store
                .submit(shard_id, |database| Ok(database.take_active_guilds()))
        })
        .collect();

    Ok(async move {
        let mut guilds = Vec::new();
        for reply in replies {
            guilds.extend(
                reply
                    .await?
                    .into_iter()
                    .map(|guild_id| guild_id.to_string()),
            );
        }
        Ok(guilds)
    })
}

/// Sends a handler's reply once its future finishes.
fn spawn_reply<Value, Work>(call: &Call<'_>, work: Result<Work, Failure>)
where
    Value: Serialize + Send,
    Work: Future<Output = Result<Value, Failure>> + Send + 'static,
{
    let work = match work {
        Ok(work) => work,
        Err(failure) => return reply_error(call, failure),
    };
    let responses = call.responses.clone();
    let stats = Arc::clone(&call.context.stats);
    let (opcode, request_id, received) = (call.opcode, call.request_id, call.received);

    tokio::spawn(async move {
        let result = work.await;

        record(&stats, opcode, received, result.as_ref().err());
        let frame = encode_reply(opcode, request_id, result);
        send(&responses, request_id, frame).await;
    });
}

/// Sends an immediate reply.
fn reply<Value: Serialize>(call: &Call<'_>, value: Result<Value, Failure>) {
    record(
        &call.context.stats,
        call.opcode,
        call.received,
        value.as_ref().err(),
    );

    let frame = encode_reply(call.opcode, call.request_id, value);
    let responses = call.responses.clone();
    let request_id = call.request_id;

    tokio::spawn(async move { send(&responses, request_id, frame).await });
}

fn reply_error(call: &Call<'_>, failure: Failure) {
    reply::<()>(call, Err(failure));
}

fn encode_reply<Value: Serialize>(
    opcode: u8,
    request_id: u32,
    result: Result<Value, Failure>,
) -> io::Result<Vec<u8>> {
    match result {
        Ok(value) => encode_frame(opcode.wrapping_add(RESPONSE_OFFSET), request_id, &value),
        Err(failure) => encode_frame(RESPONSE_ERROR, request_id, &(failure.code, failure.message)),
    }
}

/// Counts a finished request, and logs it when it was slow or failed.
///
/// Only the first few slow or failed requests between summaries are logged on their own; the
/// summary counts the rest.
fn record(stats: &Stats, opcode: u8, received: Instant, failure: Option<&Failure>) {
    let operation = operation_name(opcode);
    let took = received.elapsed();

    if stats.record_request(operation, took) {
        warning!(
            "A {operation} request took {}. Lookups wait up to MESSAGES_READ_BARRIER_MS for the stream, so a slow one usually means the stream is behind; otherwise the shard's thread is busy with cleanup or the disk is slow.",
            log::duration(took)
        );
    }

    let Some(failure) = failure else {
        return;
    };

    match failure.code {
        ERROR_OVERLOADED => {
            if Stats::add(&stats.rejected_requests, 1) < LINES_PER_INTERVAL {
                warning!(
                    "Rejected a {operation} request because its SQLite thread's queue is full. The bot is asking for more than the disk keeps up with; raise MESSAGES_WORKERS or MESSAGES_QUEUE_CAPACITY if this keeps happening."
                );
            }
        }
        ERROR_INVALID_REQUEST => {
            if Stats::add(&stats.failed_requests, 1) < LINES_PER_INTERVAL {
                warning!(
                    "Rejected an invalid {operation} request: {} If this repeats, the bot and this service may be different versions.",
                    failure.message
                );
            }
        }
        _ => {
            if Stats::add(&stats.failed_requests, 1) < LINES_PER_INTERVAL {
                log::error!("A {operation} request failed: {}", failure.message);
            }
        }
    }
}

/// Names a request for logs.
fn operation_name(opcode: u8) -> &'static str {
    match opcode {
        OP_PING => "ping",
        OP_INSERT => "insert",
        OP_GET => "get",
        OP_RECENT_BY_AUTHOR => "recent-by-author",
        OP_SEARCH_BY_AUTHOR => "search-by-author",
        OP_SEARCH_CHANNEL => "search-channel",
        OP_UPDATE_CONTENT => "update-content",
        OP_MARK_DELETED => "mark-deleted",
        OP_DELETE_EXPIRED => "delete-expired",
        OP_USAGE => "usage",
        OP_CLEANUP => "cleanup",
        OP_SET_FULL => "set-full",
        OP_TAKE_ACTIVE_GUILDS => "take-active-guilds",
        _ => "unknown",
    }
}

/// Queues an encoded frame for the connection's writer, or an error frame when encoding failed.
async fn send(responses: &Responses, request_id: u32, frame: io::Result<Vec<u8>>) {
    let frame = match frame {
        Ok(frame) => frame,
        Err(error) => match encode_frame(
            RESPONSE_ERROR,
            request_id,
            &(ERROR_INTERNAL, error.to_string()),
        ) {
            Ok(frame) => frame,
            Err(_) => return,
        },
    };

    let _ = responses.send(frame).await;
}

/// Encodes a frame. Structs become MessagePack maps so the bot reads named fields.
fn encode_frame<Value: Serialize>(
    opcode: u8,
    request_id: u32,
    value: &Value,
) -> io::Result<Vec<u8>> {
    let payload = rmp_serde::to_vec_named(value).map_err(io::Error::other)?;
    let size = 5usize
        .checked_add(payload.len())
        .filter(|size| *size <= MAXIMUM_FRAME_SIZE)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "the reply is too large"))?;
    let mut frame = Vec::with_capacity(size + 4);

    frame.extend_from_slice(&(size as u32).to_be_bytes());
    frame.push(opcode);
    frame.extend_from_slice(&request_id.to_be_bytes());
    frame.extend_from_slice(&payload);
    Ok(frame)
}

fn decode<Value: DeserializeOwned>(payload: &[u8]) -> Result<Value, Failure> {
    rmp_serde::from_slice(payload)
        .map_err(|error| Failure::invalid(format!("The request is invalid: {error}")))
}

fn snowflake(value: &str) -> Result<i64, Failure> {
    parse_snowflake(value).ok_or_else(|| Failure::invalid(format!("{value:?} isn't a Discord ID.")))
}

fn limit(count: usize) -> Result<(), Failure> {
    if count > MAXIMUM_ITEMS {
        return Err(Failure::invalid(format!(
            "A request may name at most {MAXIMUM_ITEMS} items."
        )));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        gateway::{GatewayEvent, StreamId},
        ingest::{HeadFuture, Progress, StreamHead},
    };
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use tokio::io::DuplexStream;

    /// A stream head the test moves by hand.
    struct ManualHead(Mutex<Option<StreamId>>);

    impl StreamHead for ManualHead {
        fn head(&self, _shard_id: u32) -> HeadFuture<'_> {
            let head = *self.0.lock().unwrap();
            Box::pin(async move { Ok(head) })
        }
    }

    struct Service {
        client: DuplexStream,
        context: Context,
        head: Arc<ManualHead>,
        _directory: tempfile::TempDir,
        next_id: u32,
    }

    impl Service {
        fn start() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let layout = directory.path().join("shards-2");
            fs::create_dir_all(&layout).unwrap();

            let head = Arc::new(ManualHead(Mutex::new(None)));
            let context = Context {
                store: Store::start(layout, 2, 2, 64),
                barrier: Barrier::new(
                    head.clone(),
                    Progress::new(2),
                    Duration::from_secs(2),
                    Arc::default(),
                ),
                stats: Arc::default(),
                directory: directory.path().to_owned(),
            };
            let (client, server) = tokio::io::duplex(1 << 20);

            tokio::spawn(handle_connection(server, context.clone()));

            Self {
                client,
                context,
                head,
                _directory: directory,
                next_id: 0,
            }
        }

        async fn send(&mut self, opcode: u8, payload: serde_json::Value) -> u32 {
            self.next_id += 1;
            let body = rmp_serde::to_vec(&payload).unwrap();
            let mut frame = Vec::new();

            frame.extend_from_slice(&(body.len() as u32 + 5).to_be_bytes());
            frame.push(opcode);
            frame.extend_from_slice(&self.next_id.to_be_bytes());
            frame.extend_from_slice(&body);
            self.client.write_all(&frame).await.unwrap();

            self.next_id
        }

        async fn receive(&mut self) -> (u8, u32, serde_json::Value) {
            let size = self.client.read_u32().await.unwrap() as usize;
            let mut frame = vec![0; size];
            self.client.read_exact(&mut frame).await.unwrap();

            let id = u32::from_be_bytes(frame[1..5].try_into().unwrap());
            (frame[0], id, rmp_serde::from_slice(&frame[5..]).unwrap())
        }

        async fn request(&mut self, opcode: u8, payload: serde_json::Value) -> serde_json::Value {
            self.send(opcode, payload).await;
            let (response, _, value) = self.receive().await;

            assert_eq!(
                response,
                opcode + RESPONSE_OFFSET,
                "the request failed: {value}"
            );
            value
        }

        /// Opens the test guild's shard file, so creating it doesn't delay a later request past
        /// the point the test means to race.
        async fn open_shard(&mut self) {
            self.request(OP_GET, json!([GUILD.to_string(), ["1"]]))
                .await;
        }

        /// Applies a gateway batch to the guild's shard, as a stream reader would.
        async fn ingest(&self, guild_id: i64, event: GatewayEvent, id: StreamId) {
            let shard_id = self.context.store.shard_of(guild_id);

            self.context
                .store
                .submit_internal(shard_id, move |database| database.apply_batch(&[event], id))
                .await
                .unwrap();
            self.context.barrier.progress.advance(shard_id, id);
        }
    }

    // Guild 1 << 22 is on shard 1 of 2; guild 2 << 22 is on shard 0.
    const GUILD: i64 = 1 << 22;

    fn bot_message(id: i64) -> serde_json::Value {
        json!([
            id.to_string(),
            GUILD.to_string(),
            "7",
            "8",
            null,
            1_000,
            null,
            "[]",
            "[{\"title\":\"t\"}]",
            "[]",
            "hi",
            false
        ])
    }

    fn gateway_message(id: i64) -> NewMessage {
        NewMessage {
            id,
            guild_id: GUILD,
            author_id: 7,
            channel_id: 8,
            sticker_id: None,
            created_at: 1_000,
            reference_id: None,
            attachment_urls: "[]".to_owned(),
            embeds: "[]".to_owned(),
            components: "[]".to_owned(),
            content: Some("from the gateway".to_owned()),
            deleted: false,
            format: 1,
            author_bot: false,
        }
    }

    #[tokio::test]
    async fn answers_a_ping_with_the_protocol_version() {
        let mut service = Service::start();

        assert_eq!(
            service.request(OP_PING, json!([])).await,
            json!([PROTOCOL_VERSION])
        );
    }

    #[tokio::test]
    async fn reads_what_the_same_connection_inserted() {
        let mut service = Service::start();

        // Sent back to back without waiting, so the lookup relies on per-shard ordering.
        service.send(OP_INSERT, json!([[bot_message(10)]])).await;
        service
            .send(OP_GET, json!([GUILD.to_string(), ["10"]]))
            .await;

        let (_, _, inserted) = service.receive().await;
        let (_, _, found) = service.receive().await;

        assert_eq!(inserted, json!(1));
        assert_eq!(found[0]["id"], "10");
        assert_eq!(found[0]["format"], 0);
        assert_eq!(found[0]["embeds"], "[{\"title\":\"t\"}]");
    }

    #[tokio::test]
    async fn a_missed_lookup_waits_for_the_stream() {
        let mut service = Service::start();
        let id = StreamId {
            milliseconds: 9,
            sequence: 0,
        };

        service.open_shard().await;

        // The bot saw the dispatch, so the stream holds it, but the reader hasn't stored it yet.
        *service.head.0.lock().unwrap() = Some(id);
        service
            .send(OP_GET, json!([GUILD.to_string(), ["20"]]))
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        service
            .ingest(GUILD, GatewayEvent::Created(gateway_message(20)), id)
            .await;

        let (response, _, found) = service.receive().await;
        assert_eq!(response, OP_GET + RESPONSE_OFFSET);
        assert_eq!(found[0]["content"], "from the gateway");
        assert_eq!(found[0]["format"], 1);
    }

    #[tokio::test]
    async fn an_edit_waits_for_the_message_it_edits() {
        let mut service = Service::start();
        let id = StreamId {
            milliseconds: 9,
            sequence: 0,
        };

        service.open_shard().await;
        *service.head.0.lock().unwrap() = Some(id);
        service
            .send(
                OP_UPDATE_CONTENT,
                json!([GUILD.to_string(), "30", "edited"]),
            )
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        service
            .ingest(GUILD, GatewayEvent::Created(gateway_message(30)), id)
            .await;
        service.receive().await;

        let found = service
            .request(OP_GET, json!([GUILD.to_string(), ["30"]]))
            .await;
        assert_eq!(found[0]["content"], "edited");
    }

    #[tokio::test]
    async fn finds_an_authors_recent_messages() {
        let mut service = Service::start();

        service
            .request(OP_INSERT, json!([[bot_message(10), bot_message(11)]]))
            .await;
        service
            .request(OP_MARK_DELETED, json!([GUILD.to_string(), ["10"]]))
            .await;

        let recent = service
            .request(
                OP_RECENT_BY_AUTHOR,
                json!([GUILD.to_string(), "8", "7", 10]),
            )
            .await;
        let search = service
            .request(
                OP_SEARCH_BY_AUTHOR,
                json!([GUILD.to_string(), ["7"], [], null, null, 10]),
            )
            .await;

        assert_eq!(recent.as_array().unwrap().len(), 1);
        assert_eq!(search.as_array().unwrap().len(), 2);
        assert_eq!(search[1]["deleted"], true);
    }

    #[tokio::test]
    async fn tracks_usage_and_full_guilds() {
        let mut service = Service::start();

        service.request(OP_INSERT, json!([[bot_message(10)]])).await;
        service
            .request(OP_SET_FULL, json!([GUILD.to_string(), true, 500]))
            .await;

        let usage = service
            .request(OP_USAGE, json!([[GUILD.to_string()]]))
            .await;
        let guild = &usage[GUILD.to_string()];
        assert_eq!(guild["fullSince"], 500);
        assert_eq!(guild["fullUntil"], serde_json::Value::Null);
        assert_eq!(guild["oldestCreatedAt"], 1_000);

        // A full guild's new messages aren't stored.
        assert_eq!(
            service.request(OP_INSERT, json!([[bot_message(11)]])).await,
            json!(0)
        );

        let active = service
            .request(OP_TAKE_ACTIVE_GUILDS, json!([[0, 1]]))
            .await;
        assert_eq!(active, json!([GUILD.to_string()]));
    }

    #[tokio::test]
    async fn cleans_up_a_guild_in_chunks() {
        let mut service = Service::start();
        let messages: Vec<_> = (1..=1_200).map(bot_message).collect();

        service.request(OP_INSERT, json!([messages])).await;

        let result = service
            .request(OP_CLEANUP, json!([GUILD.to_string(), 0, null, false]))
            .await;

        assert_eq!(result["deletedCount"], 1_200);
        assert_eq!(result["remainingBytes"], 0);
        assert_eq!(result["isTargetReached"], true);
        assert_eq!(
            service
                .request(OP_USAGE, json!([[GUILD.to_string()]]))
                .await[GUILD.to_string()]["cleanupCutoff"],
            1_000
        );
    }

    #[tokio::test]
    async fn expires_messages_on_the_given_shards() {
        let mut service = Service::start();
        let messages: Vec<_> = (1..=2_500).map(bot_message).collect();

        service.request(OP_INSERT, json!([messages])).await;

        // Shard 0 holds nothing, and guild 1 << 22 is on shard 1.
        assert_eq!(
            service
                .request(OP_DELETE_EXPIRED, json!([[0], [[5_000, []]]]))
                .await,
            json!(0)
        );
        assert_eq!(
            service
                .request(
                    OP_DELETE_EXPIRED,
                    json!([[1], [[5_000, [GUILD.to_string()]]]])
                )
                .await,
            json!(0)
        );
        assert_eq!(
            service
                .request(OP_DELETE_EXPIRED, json!([[1], [[5_000, []]]]))
                .await,
            json!(2_500)
        );
    }

    #[tokio::test]
    async fn rejects_invalid_requests() {
        let mut service = Service::start();

        service.send(OP_GET, json!(["not an id", []])).await;
        let (response, _, error) = service.receive().await;
        assert_eq!(response, RESPONSE_ERROR);
        assert_eq!(error[0], ERROR_INVALID_REQUEST);

        service.send(99, json!([])).await;
        let (response, _, _) = service.receive().await;
        assert_eq!(response, RESPONSE_ERROR);
    }
}
