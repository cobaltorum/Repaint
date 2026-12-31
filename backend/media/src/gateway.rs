//! Reads new messages' attachments from the gateway relay's Redis streams.
//!
//! Each shard has a reader that tails `<namespace>:{shard:<id>}:stream` with `XREAD`, its own
//! cursor, and no consumer group, so it never takes events away from the core. It starts at the
//! stream's newest entry: attachments posted while the service was down aren't buffered, since
//! their transcripts keep Discord's links.

use std::{borrow::Cow, time::Duration};

use redis::{AsyncConnectionConfig, Value};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::sync::{mpsc, watch};

use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};

/// How long an `XREAD` waits for new entries.
const BLOCK_MS: u64 = 1_000;

/// The most entries one `XREAD` returns.
const BATCH_SIZE: usize = 200;

/// How long a reader waits before retrying after Redis fails.
const RETRY_DELAY: Duration = Duration::from_secs(1);

/// Gets the Redis key of a shard's stream, as discord-core's relay names it.
pub fn stream_key(namespace: &str, shard_id: u32) -> String {
    format!("{namespace}:{{shard:{shard_id}}}:stream")
}

/// One attachment of a new message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
    pub id: String,
    pub url: String,
    pub size: u64,
}

/// A new guild message's attachments.
#[derive(Debug, PartialEq, Eq)]
pub struct NewAttachments {
    pub guild_id: String,
    pub attachments: Vec<Attachment>,
}

/// The envelope the relay writes for every dispatch.
#[derive(Deserialize)]
struct Frame<'a> {
    kind: Cow<'a, str>,
    #[serde(borrow)]
    packet: Packet<'a>,
}

/// A Discord gateway packet.
#[derive(Deserialize)]
struct Packet<'a> {
    t: Option<Cow<'a, str>>,
    #[serde(borrow)]
    d: Option<&'a RawValue>,
}

/// The parts of a `MESSAGE_CREATE` payload this service needs.
#[derive(Deserialize)]
struct MessagePayload {
    guild_id: Option<String>,
    webhook_id: Option<String>,
    #[serde(default)]
    attachments: Vec<AttachmentPayload>,
}

#[derive(Deserialize)]
struct AttachmentPayload {
    id: String,
    url: String,
    size: u64,
}

/// Reads one stream entry's `data` field.
///
/// # Returns
///
/// The attachments of a new guild message, or None for any other dispatch, a webhook's message,
/// or a message without attachments.
///
/// # Errors
///
/// Returns an error when the entry isn't JSON the relay could have written.
pub fn parse_attachments(data: &str) -> Result<Option<NewAttachments>, String> {
    let frame: Frame = serde_json::from_str(data).map_err(|error| error.to_string())?;

    if frame.kind != "dispatch" || frame.packet.t.as_deref() != Some("MESSAGE_CREATE") {
        return Ok(None);
    }
    let Some(payload) = frame.packet.d else {
        return Ok(None);
    };

    let message: MessagePayload =
        serde_json::from_str(payload.get()).map_err(|error| error.to_string())?;
    let Some(guild_id) = message.guild_id else {
        return Ok(None);
    };
    if message.webhook_id.is_some() || message.attachments.is_empty() {
        return Ok(None);
    }

    Ok(Some(NewAttachments {
        guild_id,
        attachments: message
            .attachments
            .into_iter()
            .map(|attachment| Attachment {
                id: attachment.id,
                url: attachment.url,
                size: attachment.size,
            })
            .collect(),
    }))
}

/// Tails one shard's stream until the service stops, sending each new message's attachments on.
/// A full channel drops the message's attachments and counts them as skipped.
pub async fn read_shard(
    client: redis::Client,
    namespace: String,
    shard_id: u32,
    found: mpsc::Sender<NewAttachments>,
    mut stopping: watch::Receiver<bool>,
) {
    let key = stream_key(&namespace, shard_id);
    // XREAD BLOCK holds the connection, so it needs a response timeout longer than the block.
    let config = AsyncConnectionConfig::new()
        .set_connection_timeout(Some(Duration::from_secs(5)))
        .set_response_timeout(Some(Duration::from_millis(BLOCK_MS + 5_000)));
    let mut outage = Outage::default();
    let mut cursor: Option<String> = None;
    let mut invalid_entries = 0u64;

    while !*stopping.borrow() {
        let mut connection = match client
            .get_multiplexed_async_connection_with_config(&config)
            .await
        {
            Ok(connection) => connection,
            Err(error) => {
                if let Some(progress) = outage.fail() {
                    warning!(
                        "Shard {shard_id} can't connect to Redis ({error}); {progress}. Attachments posted meanwhile are buffered once it's back."
                    );
                }
                pause(&mut stopping).await;
                continue;
            }
        };

        if let Some(lasted) = outage.recover() {
            info!(
                "Shard {shard_id} reconnected to Redis after {}.",
                log::duration(lasted)
            );
        }

        if cursor.is_none() {
            let newest: Result<Value, _> = redis::cmd("XREVRANGE")
                .arg(&key)
                .arg("+")
                .arg("-")
                .arg("COUNT")
                .arg(1)
                .query_async(&mut connection)
                .await;

            match newest
                .map_err(|error| error.to_string())
                .and_then(parse_entries)
            {
                Ok(entries) => {
                    let start = entries
                        .last()
                        .map_or_else(|| "0-0".to_owned(), |(id, _)| id.clone());
                    info!("Shard {shard_id} is reading {key} for attachments from {start}.");
                    cursor = Some(start);
                }
                Err(error) => {
                    if let Some(progress) = outage.fail() {
                        warning!(
                            "Shard {shard_id} couldn't find where {key} ends ({error}); {progress}."
                        );
                    }
                    pause(&mut stopping).await;
                    continue;
                }
            }
        }

        loop {
            let from = cursor.clone().expect("the cursor is set before reading");
            let mut command = redis::cmd("XREAD");
            command
                .arg("COUNT")
                .arg(BATCH_SIZE)
                .arg("BLOCK")
                .arg(BLOCK_MS)
                .arg("STREAMS")
                .arg(&key)
                .arg(&from);
            let read = command.query_async::<Value>(&mut connection);

            let reply = tokio::select! {
                reply = read => reply,
                _ = stopping.changed() => return,
            };

            let entries = match reply
                .map_err(|error| error.to_string())
                .and_then(parse_read)
            {
                Ok(entries) => entries,
                Err(error) => {
                    if let Some(progress) = outage.fail() {
                        warning!(
                            "Shard {shard_id} lost its Redis connection while reading ({error}); {progress}. It resumes from {from}."
                        );
                    }
                    pause(&mut stopping).await;
                    break;
                }
            };

            for (id, data) in entries {
                cursor = Some(id);

                let Some(data) = data else { continue };
                match parse_attachments(&data) {
                    Ok(Some(message)) => {
                        if found.try_send(message).is_err() {
                            crate::ingest::count_dropped();
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        invalid_entries += 1;
                        // A relay of another version writes every entry this way, so once is enough.
                        if invalid_entries == 1 {
                            warning!(
                                "Shard {shard_id} skipped a stream entry it couldn't read ({error}). Later ones are skipped quietly."
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Waits before retrying, unless the service stops first.
async fn pause(stopping: &mut watch::Receiver<bool>) {
    tokio::select! {
        _ = tokio::time::sleep(RETRY_DELAY) => {}
        _ = stopping.changed() => {}
    }
}

/// Reads an `XREAD` reply: none when it timed out, otherwise one stream's entries.
fn parse_read(reply: Value) -> Result<Vec<(String, Option<String>)>, String> {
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
fn parse_entries(reply: Value) -> Result<Vec<(String, Option<String>)>, String> {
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
            let id = text(id).ok_or_else(|| "invalid stream entry ID".to_owned())?;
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

    fn dispatch(kind: &str, payload: &str) -> String {
        format!(
            r#"{{"version":1,"kind":"dispatch","shardId":0,"epoch":"e","sequence":4,"packet":{{"op":0,"t":"{kind}","s":4,"d":{payload}}}}}"#
        )
    }

    const ATTACHMENT: &str = r#"{"id":"30","filename":"a.mp4","size":5000,"url":"https://cdn.discordapp.com/attachments/1/30/a.mp4?ex=1","proxy_url":"https://media.discordapp.net/a.mp4","content_type":"video/mp4"}"#;

    #[test]
    fn reads_a_guild_messages_attachments() {
        let payload = format!(
            r#"{{"id":"10","channel_id":"2","guild_id":"3","author":{{"id":"4"}},"content":"","attachments":[{ATTACHMENT}]}}"#
        );

        let parsed = parse_attachments(&dispatch("MESSAGE_CREATE", &payload)).unwrap();

        assert_eq!(
            parsed,
            Some(NewAttachments {
                guild_id: "3".into(),
                attachments: vec![Attachment {
                    id: "30".into(),
                    url: "https://cdn.discordapp.com/attachments/1/30/a.mp4?ex=1".into(),
                    size: 5000,
                }],
            })
        );
    }

    #[test]
    fn ignores_webhooks_direct_messages_and_other_events() {
        let webhook =
            format!(r#"{{"guild_id":"3","webhook_id":"9","attachments":[{ATTACHMENT}]}}"#);
        let direct = format!(r#"{{"attachments":[{ATTACHMENT}]}}"#);
        let plain = r#"{"guild_id":"3","attachments":[]}"#;

        assert_eq!(
            parse_attachments(&dispatch("MESSAGE_CREATE", &webhook)).unwrap(),
            None
        );
        assert_eq!(
            parse_attachments(&dispatch("MESSAGE_CREATE", &direct)).unwrap(),
            None
        );
        assert_eq!(
            parse_attachments(&dispatch("MESSAGE_CREATE", plain)).unwrap(),
            None
        );
        assert_eq!(
            parse_attachments(&dispatch("MESSAGE_UPDATE", plain)).unwrap(),
            None
        );
        assert_eq!(
            parse_attachments(&dispatch("GUILD_CREATE", r#"{"not":"a message"}"#)).unwrap(),
            None
        );
    }

    #[test]
    fn refuses_entries_that_are_not_json() {
        assert!(parse_attachments("not json").is_err());
    }

    fn bulk(text: &str) -> Value {
        Value::BulkString(text.as_bytes().to_vec())
    }

    #[test]
    fn reads_an_xread_reply() {
        let entry = |id: &str, data: &str| {
            Value::Array(vec![bulk(id), Value::Array(vec![bulk("data"), bulk(data)])])
        };
        let reply = Value::Array(vec![Value::Array(vec![
            bulk("repaint:{shard:0}:stream"),
            Value::Array(vec![entry("1-0", "a"), entry("1-1", "b")]),
        ])]);

        assert_eq!(
            parse_read(reply).unwrap(),
            [
                ("1-0".into(), Some("a".into())),
                ("1-1".into(), Some("b".into()))
            ]
        );
        assert!(parse_read(Value::Nil).unwrap().is_empty());
    }

    #[test]
    fn names_streams_like_discord_core() {
        assert_eq!(stream_key("repaint", 3), "repaint:{shard:3}:stream");
    }
}
