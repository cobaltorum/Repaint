//! Each shard's Redis stream, where the relay leaves Discord's events for the other services.

use std::{fmt, time::Duration};

use redis::{
    AsyncConnectionConfig, Client, RedisResult, Value,
    aio::{ConnectionLike, MultiplexedConnection},
};

/// How long [`read_new`] waits for an entry.
const BLOCK: Duration = Duration::from_secs(1);

/// Gets the Redis key of a shard's stream.
pub fn stream_key(namespace: &str, shard_id: u32) -> String {
    format!("{namespace}:{{shard:{shard_id}}}:stream")
}

/// A Redis stream entry ID, ordered the way Redis orders them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct StreamId {
    /// The milliseconds part.
    pub milliseconds: u64,

    /// The sequence within the millisecond.
    pub sequence: u64,
}

impl StreamId {
    /// Parses an ID such as `1700000000000-3`.
    pub fn parse(value: &str) -> Option<Self> {
        let (milliseconds, sequence) = value.split_once('-')?;

        Some(Self {
            milliseconds: milliseconds.parse().ok()?,
            sequence: sequence.parse().ok()?,
        })
    }

    /// Gets the highest ID below this one, so reading after it includes this one.
    #[must_use]
    pub fn previous(self) -> Self {
        match self.sequence.checked_sub(1) {
            Some(sequence) => Self { sequence, ..self },
            None => Self {
                milliseconds: self.milliseconds.saturating_sub(1),
                sequence: u64::MAX,
            },
        }
    }
}

impl fmt::Display for StreamId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}-{}", self.milliseconds, self.sequence)
    }
}

/// A stream entry's ID and the event it holds, which is none when the entry is malformed.
pub type Entry = (StreamId, Option<String>);

/// Opens a connection for [`read_new`], which nothing else can use while it waits.
///
/// # Errors
///
/// Returns an error when Redis can't be reached.
pub async fn connect(client: &Client) -> RedisResult<MultiplexedConnection> {
    let config = AsyncConnectionConfig::new()
        .set_connection_timeout(Some(Duration::from_secs(5)))
        .set_response_timeout(Some(BLOCK + Duration::from_secs(5)));

    client
        .get_multiplexed_async_connection_with_config(&config)
        .await
}

/// Reads a stream's entries after an ID, oldest first. Without any, it waits a second for one.
///
/// # Errors
///
/// Returns an error when Redis can't be reached or answers with something else.
pub async fn read_new(
    redis: &mut impl ConnectionLike,
    key: &str,
    after: StreamId,
    count: usize,
) -> Result<Vec<Entry>, String> {
    let reply = redis::cmd("XREAD")
        .arg("COUNT")
        .arg(count)
        .arg("BLOCK")
        .arg(BLOCK.as_millis() as u64)
        .arg("STREAMS")
        .arg(key)
        .arg(after.to_string())
        .query_async::<Value>(redis)
        .await;

    parse_read(reply.map_err(|error| error.to_string())?)
}

/// Reads a stream's newest entry, or none when it's empty.
///
/// # Errors
///
/// Returns an error when Redis can't be reached or answers with something else.
pub async fn read_newest(
    redis: &mut impl ConnectionLike,
    key: &str,
) -> Result<Option<Entry>, String> {
    read_end(redis, key, ("XREVRANGE", "+", "-")).await
}

/// Reads a stream's entries after one ID and up to another, oldest first.
///
/// # Errors
///
/// Returns an error when Redis can't be reached or answers with something else.
pub async fn read_between(
    redis: &mut impl ConnectionLike,
    key: &str,
    (after, until): (StreamId, StreamId),
    count: usize,
) -> Result<Vec<Entry>, String> {
    let reply = redis::cmd("XRANGE")
        .arg(key)
        .arg(format!("({after}"))
        .arg(until.to_string())
        .arg("COUNT")
        .arg(count)
        .query_async::<Value>(redis)
        .await;

    parse_entries(reply.map_err(|error| error.to_string())?)
}

/// Finds the IDs of a stream's oldest and newest entries, or none when it's empty.
///
/// # Errors
///
/// Returns an error when Redis can't be reached or answers with something else.
pub async fn read_ends(
    redis: &mut impl ConnectionLike,
    key: &str,
) -> Result<Option<(StreamId, StreamId)>, String> {
    let oldest = read_end(redis, key, ("XRANGE", "-", "+")).await?;
    let newest = read_newest(redis, key).await?;

    Ok(oldest
        .zip(newest)
        .map(|((oldest, _), (newest, _))| (oldest, newest)))
}

/// Reads the first entry that a range command finds.
async fn read_end(
    redis: &mut impl ConnectionLike,
    key: &str,
    (command, from, to): (&str, &str, &str),
) -> Result<Option<Entry>, String> {
    let reply = redis::cmd(command)
        .arg(key)
        .arg(from)
        .arg(to)
        .arg("COUNT")
        .arg(1)
        .query_async::<Value>(redis)
        .await;

    let entries = parse_entries(reply.map_err(|error| error.to_string())?)?;

    Ok(entries.into_iter().next())
}

/// Reads an `XREAD` reply: none when it timed out, otherwise one stream's entries.
fn parse_read(reply: Value) -> Result<Vec<Entry>, String> {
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

        entries.extend(parse_entries(pair.pop().unwrap_or(Value::Nil))?);
    }

    Ok(entries)
}

/// Reads a list of stream entries, each an ID and its field/value list.
fn parse_entries(reply: Value) -> Result<Vec<Entry>, String> {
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

    #[test]
    fn orders_stream_ids_like_redis() {
        let earlier = StreamId::parse("1700000000000-9").unwrap();
        let later = StreamId::parse("1700000000001-0").unwrap();

        assert!(earlier < later);
        assert_eq!(later.to_string(), "1700000000001-0");
        assert_eq!(StreamId::parse("nope"), None);
        assert_eq!(
            later.previous().to_string(),
            format!("1700000000000-{}", u64::MAX)
        );
        assert!(earlier < later.previous());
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
                (
                    StreamId {
                        milliseconds: 1,
                        sequence: 0
                    },
                    Some("a".into())
                ),
                (
                    StreamId {
                        milliseconds: 1,
                        sequence: 1
                    },
                    Some("b".into())
                )
            ]
        );
        assert!(parse_read(Value::Nil).unwrap().is_empty());
    }

    #[test]
    fn names_streams_like_the_typescript_version() {
        assert_eq!(stream_key("repaint", 3), "repaint:{shard:3}:stream");
    }
}
