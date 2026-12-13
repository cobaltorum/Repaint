//! Reads the gateway relay's stream entries.
//!
//! The relay stores each dispatch as JSON in the entry's `data` field. Only message creations and
//! deletions matter here, so other dispatches are recognized by their type without parsing their
//! payload.

use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::{borrow::Cow, fmt};

/// Discord's epoch, the start of snowflake timestamps, in milliseconds since the Unix epoch.
const DISCORD_EPOCH: u64 = 1_420_070_400_000;

/// Introduces forwarded text in what is stored. The bot's `FORWARDED_LABEL` is the same.
const FORWARDED_LABEL: &str = "[Forwarded message]";

/// The type Discord gives a message reference that forwards rather than replies.
const FORWARD_REFERENCE: u8 = 1;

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

/// A message to store, from the gateway or from the bot.
#[derive(Clone, Debug, PartialEq)]
pub struct NewMessage {
    pub id: i64,
    pub guild_id: i64,
    pub author_id: i64,
    pub channel_id: i64,
    pub sticker_id: Option<i64>,
    /// When the message was sent, in milliseconds since the Unix epoch.
    pub created_at: i64,
    pub reference_id: Option<i64>,
    /// The attachment URLs, as a JSON array.
    pub attachment_urls: String,
    /// The embeds, as a JSON array.
    pub embeds: String,
    /// The components, as a JSON array.
    pub components: String,
    pub content: Option<String>,
    pub deleted: bool,
    /// 1 when the embeds and components are Discord's raw JSON, 0 when they're discord-core's.
    pub format: u8,
    /// Whether a bot or a webhook sent it.
    pub author_bot: bool,
}

/// A change to the store described by one dispatch.
#[derive(Debug, PartialEq)]
pub enum GatewayEvent {
    /// A message was sent in a guild.
    Created(NewMessage),

    /// Messages in a guild were deleted.
    Deleted {
        guild_id: i64,
        message_ids: Vec<i64>,
    },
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

/// The parts of a `MESSAGE_CREATE` payload the store keeps.
#[derive(Deserialize)]
struct MessagePayload<'a> {
    id: Snowflake,
    channel_id: Snowflake,
    guild_id: Option<Snowflake>,
    author: Author,
    #[serde(default)]
    webhook_id: Option<Snowflake>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    attachments: Vec<Attachment>,
    #[serde(borrow, default)]
    embeds: Option<&'a RawValue>,
    #[serde(borrow, default)]
    components: Option<&'a RawValue>,
    #[serde(default)]
    sticker_items: Option<Vec<StickerItem>>,
    #[serde(default)]
    message_reference: Option<MessageReference>,
    /// The messages it forwards. Discord keeps a forward's text and files here and leaves the
    /// message itself empty.
    #[serde(default)]
    message_snapshots: Option<Vec<Snapshot>>,
}

#[derive(Deserialize)]
struct Snapshot {
    // An entry in a shape not seen before loses only its own text and files, never the message.
    #[serde(default)]
    message: SnapshotMessage,
}

/// The parts of a forwarded message the store keeps.
#[derive(Default, Deserialize)]
struct SnapshotMessage {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
struct Author {
    id: Snowflake,
    #[serde(default)]
    bot: bool,
}

#[derive(Deserialize)]
struct Attachment {
    url: String,
}

#[derive(Deserialize)]
struct StickerItem {
    id: Snowflake,
}

#[derive(Deserialize)]
struct MessageReference {
    #[serde(rename = "type", default)]
    kind: Option<u8>,
    #[serde(default)]
    message_id: Option<Snowflake>,
}

/// A `MESSAGE_DELETE` payload.
#[derive(Deserialize)]
struct DeletePayload {
    id: Snowflake,
    guild_id: Option<Snowflake>,
}

/// A `MESSAGE_DELETE_BULK` payload.
#[derive(Deserialize)]
struct DeleteBulkPayload {
    ids: Vec<Snowflake>,
    guild_id: Option<Snowflake>,
}

/// A Discord ID, sent as a string and stored as SQLite's signed integer.
struct Snowflake(i64);

impl<'de> Deserialize<'de> for Snowflake {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Cow::<str>::deserialize(deserializer)?;

        parse_snowflake(&value)
            .map(Snowflake)
            .ok_or_else(|| serde::de::Error::custom(format!("invalid snowflake {value:?}")))
    }
}

/// Parses a Discord ID that fits SQLite's signed integer, as every snowflake does.
pub fn parse_snowflake(value: &str) -> Option<i64> {
    value.parse::<i64>().ok().filter(|id| *id > 0)
}

/// Gets when a message was sent from its ID.
pub fn created_at(id: i64) -> i64 {
    ((id as u64 >> 22) + DISCORD_EPOCH) as i64
}

/// Reads one stream entry's `data` field.
///
/// # Errors
///
/// Returns an error when the entry isn't a dispatch the relay could have written, or a message
/// dispatch is missing a field the store needs.
pub fn parse_entry(data: &str) -> Result<Option<GatewayEvent>, String> {
    let frame: Frame = serde_json::from_str(data).map_err(|error| error.to_string())?;
    if frame.kind != "dispatch" {
        return Ok(None);
    }

    let Some(kind) = frame.packet.t else {
        return Ok(None);
    };
    let Some(payload) = frame.packet.d else {
        return Ok(None);
    };
    let payload = payload.get();

    match kind.as_ref() {
        "MESSAGE_CREATE" => {
            parse_message(payload).map(|message| message.map(GatewayEvent::Created))
        }
        "MESSAGE_DELETE" => {
            let deleted: DeletePayload =
                serde_json::from_str(payload).map_err(|error| error.to_string())?;

            Ok(deleted.guild_id.map(|guild_id| GatewayEvent::Deleted {
                guild_id: guild_id.0,
                message_ids: vec![deleted.id.0],
            }))
        }
        "MESSAGE_DELETE_BULK" => {
            let deleted: DeleteBulkPayload =
                serde_json::from_str(payload).map_err(|error| error.to_string())?;

            Ok(deleted.guild_id.map(|guild_id| GatewayEvent::Deleted {
                guild_id: guild_id.0,
                message_ids: deleted.ids.into_iter().map(|id| id.0).collect(),
            }))
        }
        _ => Ok(None),
    }
}

/// Reads a `MESSAGE_CREATE` payload, or returns None for a message sent outside a guild.
fn parse_message(payload: &str) -> Result<Option<NewMessage>, String> {
    let message: MessagePayload =
        serde_json::from_str(payload).map_err(|error| error.to_string())?;
    let Some(guild_id) = message.guild_id else {
        return Ok(None);
    };

    let snapshots = message.message_snapshots.unwrap_or_default();
    let urls: Vec<&str> = message
        .attachments
        .iter()
        .chain(
            snapshots
                .iter()
                .flat_map(|snapshot| &snapshot.message.attachments),
        )
        .map(|attachment| attachment.url.as_str())
        .collect();
    let attachment_urls = serde_json::to_string(&urls).map_err(|error| error.to_string())?;

    Ok(Some(NewMessage {
        id: message.id.0,
        guild_id: guild_id.0,
        author_id: message.author.id.0,
        channel_id: message.channel_id.0,
        sticker_id: message
            .sticker_items
            .and_then(|stickers| stickers.into_iter().next())
            .map(|sticker| sticker.id.0),
        created_at: created_at(message.id.0),
        // A forward also points at a message, possibly in another server, which it doesn't
        // reply to.
        reference_id: message
            .message_reference
            .filter(|reference| reference.kind != Some(FORWARD_REFERENCE))
            .and_then(|reference| reference.message_id)
            .map(|id| id.0),
        attachment_urls,
        embeds: json_array(message.embeds),
        components: json_array(message.components),
        content: message_text(message.content, &snapshots),
        deleted: false,
        format: 1,
        author_bot: message.author.bot || message.webhook_id.is_some(),
    }))
}

/// Gets a message's own text, followed by the text of anything it forwards. Discord sends an
/// empty string for a message without text; the store keeps null.
fn message_text(own: Option<String>, snapshots: &[Snapshot]) -> Option<String> {
    let forwarded = snapshots
        .iter()
        .filter_map(|snapshot| snapshot.message.content.as_deref())
        .filter(|content| !content.is_empty())
        .map(|content| format!("{FORWARDED_LABEL}\n{content}"));
    let parts: Vec<String> = own
        .filter(|content| !content.is_empty())
        .into_iter()
        .chain(forwarded)
        .collect();

    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

/// Keeps a raw JSON array as sent, or an empty array when it's absent or null.
fn json_array(value: Option<&RawValue>) -> String {
    match value.map(RawValue::get) {
        Some(raw) if raw.trim_start().starts_with('[') => raw.to_owned(),
        _ => "[]".to_owned(),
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

    #[test]
    fn parses_a_guild_message() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{
                "id":"1300000000000000001","channel_id":"200","guild_id":"100",
                "author":{"id":"300","username":"someone"},
                "content":"hello \"there\"",
                "attachments":[{"id":"1","url":"https://cdn/a.png"}],
                "embeds":[{"title":"t","color":255}],
                "components":[{"type":1,"components":[]}],
                "sticker_items":[{"id":"400","name":"s"},{"id":"401","name":"t"}],
                "message_reference":{"message_id":"500","channel_id":"200"},
                "mentions":[],"tts":false
            }"#,
        );

        let Some(GatewayEvent::Created(message)) = parse_entry(&entry).unwrap() else {
            panic!("the message wasn't parsed");
        };

        assert_eq!(message.id, 1_300_000_000_000_000_001);
        assert_eq!(message.guild_id, 100);
        assert_eq!(message.author_id, 300);
        assert_eq!(message.channel_id, 200);
        assert_eq!(message.sticker_id, Some(400));
        assert_eq!(message.reference_id, Some(500));
        assert_eq!(message.content.as_deref(), Some("hello \"there\""));
        assert_eq!(message.attachment_urls, r#"["https://cdn/a.png"]"#);
        assert_eq!(message.embeds, r#"[{"title":"t","color":255}]"#);
        assert_eq!(message.components, r#"[{"type":1,"components":[]}]"#);
        assert_eq!(message.created_at, created_at(1_300_000_000_000_000_001));
        assert_eq!(message.format, 1);
        assert!(!message.author_bot);
    }

    #[test]
    fn marks_bots_and_webhooks_as_bots() {
        for author in [
            r#""author":{"id":"3","bot":true}"#,
            r#""author":{"id":"3"},"webhook_id":"3""#,
        ] {
            let entry = dispatch(
                "MESSAGE_CREATE",
                &format!(
                    r#"{{"id":"10","channel_id":"2","guild_id":"1",{author},"content":"hi"}}"#
                ),
            );

            let Some(GatewayEvent::Created(message)) = parse_entry(&entry).unwrap() else {
                panic!("the message wasn't parsed");
            };

            assert!(message.author_bot);
        }
    }

    #[test]
    fn stores_empty_content_as_null_and_missing_arrays_as_empty() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{"id":"10","channel_id":"2","guild_id":"1","author":{"id":"3"},"content":"","components":null}"#,
        );

        let Some(GatewayEvent::Created(message)) = parse_entry(&entry).unwrap() else {
            panic!("the message wasn't parsed");
        };

        assert_eq!(message.content, None);
        assert_eq!(message.attachment_urls, "[]");
        assert_eq!(message.embeds, "[]");
        assert_eq!(message.components, "[]");
        assert_eq!(message.sticker_id, None);
        assert_eq!(message.reference_id, None);
    }

    #[test]
    fn ignores_direct_messages() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{"id":"10","channel_id":"2","author":{"id":"3"},"content":"hi"}"#,
        );

        assert_eq!(parse_entry(&entry).unwrap(), None);
    }

    #[test]
    fn parses_deletions() {
        let single = dispatch(
            "MESSAGE_DELETE",
            r#"{"id":"10","channel_id":"2","guild_id":"1"}"#,
        );
        let bulk = dispatch(
            "MESSAGE_DELETE_BULK",
            r#"{"ids":["10","11"],"channel_id":"2","guild_id":"1"}"#,
        );

        assert_eq!(
            parse_entry(&single).unwrap(),
            Some(GatewayEvent::Deleted {
                guild_id: 1,
                message_ids: vec![10]
            })
        );
        assert_eq!(
            parse_entry(&bulk).unwrap(),
            Some(GatewayEvent::Deleted {
                guild_id: 1,
                message_ids: vec![10, 11]
            })
        );
    }

    #[test]
    fn skips_other_dispatches_without_reading_them() {
        let entry = dispatch("GUILD_CREATE", r#"{"not":"a message"}"#);

        assert_eq!(parse_entry(&entry).unwrap(), None);
    }

    #[test]
    fn rejects_a_message_without_an_author() {
        let entry = dispatch(
            "MESSAGE_CREATE",
            r#"{"id":"10","channel_id":"2","guild_id":"1"}"#,
        );

        assert!(parse_entry(&entry).is_err());
    }

    #[test]
    fn orders_stream_ids_like_redis() {
        let earlier = StreamId::parse("1700000000000-9").unwrap();
        let later = StreamId::parse("1700000000001-0").unwrap();

        assert!(earlier < later);
        assert_eq!(later.to_string(), "1700000000001-0");
        assert_eq!(StreamId::parse("nope"), None);
    }
}
