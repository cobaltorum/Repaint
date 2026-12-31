//! Answers the core's requests about messages over a socket.
//!
//! Each frame is a 4-byte big-endian length, then a 1-byte opcode, a 4-byte request ID, and a
//! MessagePack payload. Replies use the request's opcode plus 128.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io,
    path::PathBuf,
    sync::{Arc, atomic::Ordering},
    time::Instant,
};

use futures_util::future::try_join_all;
use repaint_service::{error, info, log, warning};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
};

use crate::messages::{
    cleanup::{CleanupResult, Expiry, delete_expired as remove_expired, free_storage},
    events::{NewMessage, parse_snowflake},
    shard::{RequestError, Requests},
    stats::Stats,
    store::{AuthorSearch, ChannelSearch, StoredMessage, Usage, shard_of},
};

/// The protocol version the core checks when it connects.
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
    /// Each shard's queue, by its ID.
    pub shards: Arc<[Requests]>,
    /// The folder holding one folder of files per shard count.
    pub directory: PathBuf,
    pub stats: Arc<Stats>,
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

impl From<RequestError> for Failure {
    fn from(error: RequestError) -> Self {
        match error {
            RequestError::Overloaded => Self {
                code: ERROR_OVERLOADED,
                message: "The message queue is full.".to_owned(),
            },
            RequestError::Failed(message) => Self {
                code: ERROR_INTERNAL,
                message,
            },
        }
    }
}

impl Context {
    /// Gets the queue of a server's shard.
    fn shard(&self, guild_id: i64) -> &Requests {
        &self.shards[shard_of(guild_id, self.shards.len() as u32) as usize]
    }

    /// Groups things by the shard of the server they belong to.
    fn by_shard<Item>(
        &self,
        items: impl IntoIterator<Item = (i64, Item)>,
    ) -> impl Iterator<Item = (&Requests, Vec<Item>)> {
        let mut groups: BTreeMap<u32, Vec<Item>> = BTreeMap::new();
        for (guild_id, item) in items {
            let shard_id = shard_of(guild_id, self.shards.len() as u32);
            groups.entry(shard_id).or_default().push(item);
        }
        groups
            .into_iter()
            .map(|(shard_id, items)| (&self.shards[shard_id as usize], items))
    }
}

/// A message the core sends to store, as a positional array.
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

/// Serves one core connection, logging when it opens and closes.
pub async fn serve<Stream>(stream: Stream, context: Context)
where
    Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let connections = &context.stats.connections;
    let open = connections.fetch_add(1, Ordering::Relaxed) + 1;

    info!("The core connected ({open} open).");

    let result = handle_connection(stream, context.clone()).await;
    let open = context.stats.connections.fetch_sub(1, Ordering::Relaxed) - 1;

    match result {
        Ok(()) => info!("The core disconnected ({open} open)."),
        Err(error) => {
            warning!("A connection from the core closed with an error ({error}); {open} open.")
        }
    }
}

/// Serves one connection until the core closes it.
///
/// Each request joins its shard's queue before the next frame is read, so requests from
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

/// Stores messages the core fetched itself.
fn insert(
    context: &Context,
    messages: Vec<InsertMessage>,
) -> Result<impl Future<Output = Result<usize, Failure>> + use<>, Failure> {
    limit(messages.len())?;

    let messages = messages
        .into_iter()
        .map(|message| {
            let InsertMessage(
                id,
                guild_id,
                author_id,
                channel_id,
                sticker_id,
                // The ID says when it was sent.
                _created_at,
                reference_id,
                attachment_urls,
                embeds,
                components,
                content,
                deleted,
            ) = message;
            let guild_id = snowflake(&guild_id)?;

            Ok((
                guild_id,
                NewMessage {
                    id: snowflake(&id)?,
                    guild_id,
                    author_id: snowflake(&author_id)?,
                    channel_id: snowflake(&channel_id)?,
                    sticker_id: sticker_id.as_deref().map(snowflake).transpose()?,
                    reference_id: reference_id.as_deref().map(snowflake).transpose()?,
                    attachment_urls,
                    embeds,
                    components,
                    content,
                    deleted,
                    format: 0,
                    // shortcut: the core doesn't say this for messages it fetched itself (purge
                    // history), so they count as people's; have it say so if bots' messages show up.
                    author_bot: false,
                },
            ))
        })
        .collect::<Result<Vec<_>, Failure>>()?;
    let replies: Vec<_> = context
        .by_shard(messages)
        .map(|(shard, messages)| shard.run(move |store| store.insert(&messages)))
        .collect();
    let stats = Arc::clone(&context.stats);

    Ok(async move {
        let inserted = try_join_all(replies).await?.into_iter().sum();
        Stats::add(&stats.core_messages, inserted as u64);
        Ok(inserted)
    })
}

/// Gets messages by their IDs.
fn get(
    context: &Context,
    guild_id: String,
    message_ids: Vec<String>,
) -> Result<impl Future<Output = Result<Vec<StoredMessage>, Failure>> + use<>, Failure> {
    limit(message_ids.len())?;

    let guild_id = snowflake(&guild_id)?;
    let message_ids = snowflakes(&message_ids)?;
    let reply = context
        .shard(guild_id)
        .run(move |store| store.get(guild_id, &message_ids));

    Ok(async move { Ok(reply.await?) })
}

/// Gets an author's newest messages in a channel that aren't deleted.
fn recent_by_author(
    context: &Context,
    (guild_id, channel_id, author_id, limit): (String, String, String, u32),
) -> Result<impl Future<Output = Result<Vec<StoredMessage>, Failure>> + use<>, Failure> {
    search_channel(
        context,
        (
            guild_id,
            channel_id,
            Some(author_id),
            None,
            i64::MAX.to_string(),
            limit,
        ),
    )
}

/// The most authors or channels one search may name. Each author is a query of their own.
const MAXIMUM_SEARCH_FILTERS: usize = 25;

/// Gets one page of some authors' messages, in some channels or all of them.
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

    let search = AuthorSearch {
        guild_id: snowflake(&guild_id)?,
        author_ids: snowflakes(&author_ids)?,
        channel_ids: snowflakes(&channel_ids)?,
        before_id: before_id.as_deref().map(snowflake).transpose()?,
        after_id: after_id.as_deref().map(snowflake).transpose()?,
        limit: limit.min(MAXIMUM_LIMIT),
    };
    let reply = context
        .shard(search.guild_id)
        .run(move |store| store.search_by_author(&search));

    Ok(async move { Ok(reply.await?) })
}

/// Gets a channel's messages that aren't deleted, from one on or the newest.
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
    let reply = context
        .shard(search.guild_id)
        .run(move |store| store.search_channel(&search));

    Ok(async move { Ok(reply.await?) })
}

/// Replaces a message's text.
fn update_content(
    context: &Context,
    (guild_id, message_id, content): (String, String, String),
) -> Result<impl Future<Output = Result<(), Failure>> + use<>, Failure> {
    let guild_id = snowflake(&guild_id)?;
    let message_id = snowflake(&message_id)?;
    let reply = context
        .shard(guild_id)
        .run(move |store| store.update_content(guild_id, message_id, &content));

    Ok(async move {
        reply.await?;
        Ok(())
    })
}

/// Marks messages as deleted.
fn mark_deleted(
    context: &Context,
    guild_id: String,
    message_ids: Vec<String>,
) -> Result<impl Future<Output = Result<(), Failure>> + use<>, Failure> {
    limit(message_ids.len())?;

    let guild_id = snowflake(&guild_id)?;
    let message_ids = snowflakes(&message_ids)?;
    let reply = context
        .shard(guild_id)
        .run(move |store| store.mark_deleted(guild_id, &message_ids));

    Ok(async move {
        reply.await?;
        Ok(())
    })
}

/// Removes expired messages. The core names every shard, since one core looks after them all.
fn delete_expired(
    context: &Context,
    shard_ids: Vec<u32>,
    passes: Vec<(i64, Vec<String>)>,
) -> Result<impl Future<Output = Result<usize, Failure>> + use<>, Failure> {
    limit(passes.len())?;
    check_shards(context, &shard_ids)?;
    if shard_ids.iter().collect::<HashSet<_>>().len() != context.shards.len() {
        return Err(Failure::invalid("Expiry has to name every shard."));
    }

    let passes = passes
        .into_iter()
        .map(|(created_before, guild_ids)| {
            Ok(Expiry {
                created_before,
                except_guild_ids: snowflakes(&guild_ids)?.into(),
            })
        })
        .collect::<Result<Vec<_>, Failure>>()?;
    let (shards, directory) = (Arc::clone(&context.shards), context.directory.clone());
    let started = Instant::now();

    Ok(async move {
        let removed = remove_expired(&shards, &passes, &directory).await?;

        info!(
            "Removed {} in {}.",
            log::plural(removed as u64, "expired message", "expired messages"),
            log::duration(started.elapsed())
        );
        Ok(removed)
    })
}

/// Gets how much some servers store.
fn usage(
    context: &Context,
    guild_ids: Vec<String>,
) -> Result<impl Future<Output = Result<HashMap<String, Usage>, Failure>> + use<>, Failure> {
    limit(guild_ids.len())?;

    let guild_ids = snowflakes(&guild_ids)?;
    let replies: Vec<_> = context
        .by_shard(guild_ids.into_iter().map(|id| (id, id)))
        .map(|(shard, guild_ids)| {
            shard.run(move |store| {
                guild_ids
                    .into_iter()
                    .map(|id| Ok((id, store.usage(id)?)))
                    .collect::<Result<Vec<_>, String>>()
            })
        })
        .collect();

    Ok(async move {
        let found = try_join_all(replies).await?.into_iter().flatten();
        Ok(found.map(|(id, usage)| (id.to_string(), usage)).collect())
    })
}

/// Removes a server's oldest messages until it stores little enough.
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
    let shard = context.shard(guild_id).clone();
    let started = Instant::now();

    Ok(async move {
        let result = free_storage(
            &shard,
            guild_id,
            target_bytes,
            created_before,
            should_bypass_overflow,
        )
        .await?;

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

/// Records that a guild's storage filled up or stopped being full.
fn set_full(
    context: &Context,
    guild_id: String,
    is_full: bool,
    at: i64,
) -> Result<impl Future<Output = Result<(), Failure>> + use<>, Failure> {
    let guild_id = snowflake(&guild_id)?;
    let reply = context
        .shard(guild_id)
        .run(move |store| store.set_full(guild_id, is_full, at));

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

/// Takes the servers that received messages since the last call, and the full ones.
fn take_active_guilds(
    context: &Context,
    shard_ids: Vec<u32>,
) -> Result<impl Future<Output = Result<Vec<String>, Failure>> + use<>, Failure> {
    check_shards(context, &shard_ids)?;

    let replies: Vec<_> = shard_ids
        .into_iter()
        .map(|shard_id| {
            context.shards[shard_id as usize].run(|store| Ok(store.take_active_guilds()))
        })
        .collect();

    Ok(async move {
        let guilds = try_join_all(replies).await?.into_iter().flatten();
        Ok(guilds.map(|guild_id| guild_id.to_string()).collect())
    })
}

fn check_shards(context: &Context, shard_ids: &[u32]) -> Result<(), Failure> {
    match shard_ids
        .iter()
        .find(|shard_id| **shard_id as usize >= context.shards.len())
    {
        Some(shard_id) => Err(Failure::invalid(format!("Shard {shard_id} doesn't exist."))),
        None => limit(shard_ids.len()),
    }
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

    // Removing many messages takes a while, and nothing waits for it.
    let is_removal = matches!(opcode, OP_DELETE_EXPIRED | OP_CLEANUP);

    if !is_removal && stats.record_request(operation, took) {
        warning!(
            "A {operation} request took {}. Either its shard is catching up, which requests wait for up to MESSAGES_READ_BARRIER_MS, or the disk is slow.",
            log::duration(took)
        );
    }

    let Some(failure) = failure else {
        return;
    };

    match failure.code {
        ERROR_OVERLOADED => {
            if Stats::add(&stats.rejected_requests, 1) < log::LINES_PER_INTERVAL {
                warning!(
                    "Rejected a {operation} request because its shard's queue is full. The disk isn't keeping up; raise MESSAGES_QUEUE_CAPACITY if this only happens in bursts."
                );
            }
        }
        ERROR_INVALID_REQUEST => {
            if Stats::add(&stats.failed_requests, 1) < log::LINES_PER_INTERVAL {
                warning!(
                    "Rejected an invalid {operation} request: {} If this repeats, the core and the relay may be different versions.",
                    failure.message
                );
            }
        }
        _ => {
            if Stats::add(&stats.failed_requests, 1) < log::LINES_PER_INTERVAL {
                error!("A {operation} request failed: {}", failure.message);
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

/// Encodes a frame. Structs become MessagePack maps so the core reads named fields.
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

fn snowflakes(values: &[String]) -> Result<Vec<i64>, Failure> {
    values.iter().map(|value| snowflake(value)).collect()
}

fn limit(count: usize) -> Result<(), Failure> {
    if count > MAXIMUM_ITEMS {
        return Err(Failure::invalid(format!(
            "A request may name at most {MAXIMUM_ITEMS} items."
        )));
    }

    Ok(())
}
