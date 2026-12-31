//! Each shard's Redis stream, where Discord's events wait for the core.

use std::fmt;

use redis::{Value, aio::ConnectionManager};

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
}

impl fmt::Display for StreamId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}-{}", self.milliseconds, self.sequence)
    }
}

/// A stream entry's ID and the event it holds, which is none when the entry is malformed.
pub type Entry = (StreamId, Option<String>);

/// Reads a stream's entries after one ID and up to another, oldest first.
///
/// # Errors
///
/// Returns an error when Redis can't be reached or answers with something else.
pub async fn read_between(
    redis: &mut ConnectionManager,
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
    redis: &mut ConnectionManager,
    key: &str,
) -> Result<Option<(StreamId, StreamId)>, String> {
    let mut ends = [StreamId::default(); 2];

    for (end, (command, from, to)) in ends
        .iter_mut()
        .zip([("XRANGE", "-", "+"), ("XREVRANGE", "+", "-")])
    {
        let reply = redis::cmd(command)
            .arg(key)
            .arg(from)
            .arg(to)
            .arg("COUNT")
            .arg(1)
            .query_async::<Value>(redis)
            .await;
        let entries = parse_entries(reply.map_err(|error| error.to_string())?)?;

        match entries.first() {
            Some((id, _)) => *end = *id,
            None => return Ok(None),
        }
    }

    Ok(Some((ends[0], ends[1])))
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
    }

    #[test]
    fn names_streams_like_the_typescript_version() {
        assert_eq!(stream_key("repaint", 3), "repaint:{shard:3}:stream");
    }
}
