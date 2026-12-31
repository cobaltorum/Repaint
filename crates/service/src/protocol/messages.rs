//! What the relay answers about stored messages. IDs are sent as text and times in milliseconds
//! since 1970.

use serde::{Deserialize, Serialize};

/// The version the core checks when it connects. Raise it when a request changes.
pub const VERSION: u8 = 1;

pub const OP_INSERT: u8 = 2;
pub const OP_GET: u8 = 3;
pub const OP_RECENT_BY_AUTHOR: u8 = 4;
pub const OP_SEARCH_BY_AUTHOR: u8 = 5;
pub const OP_UPDATE_CONTENT: u8 = 6;
pub const OP_MARK_DELETED: u8 = 7;
pub const OP_DELETE_EXPIRED: u8 = 8;
pub const OP_USAGE: u8 = 9;
pub const OP_CLEANUP: u8 = 10;
pub const OP_SET_FULL: u8 = 11;
pub const OP_TAKE_ACTIVE_GUILDS: u8 = 12;
pub const OP_SEARCH_CHANNEL: u8 = 13;

/// The type Discord gives a message reference that forwards rather than replies.
pub const FORWARD_REFERENCE: u8 = 1;

/// Introduces forwarded text in what's stored.
const FORWARDED_LABEL: &str = "[Forwarded message]";

/// Gets a message's own text, followed by the text of anything it forwards. Discord sends an
/// empty string for a message without text, for which this is none.
pub fn message_text<'a>(
    own: Option<&'a str>,
    forwarded: impl IntoIterator<Item = &'a str>,
) -> Option<String> {
    let forwarded = forwarded
        .into_iter()
        .filter(|content| !content.is_empty())
        .map(|content| format!("{FORWARDED_LABEL}\n{content}"));
    let own = own.filter(|content| !content.is_empty()).map(str::to_owned);
    let parts: Vec<_> = own.into_iter().chain(forwarded).collect();
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

/// A stored message as the core receives it.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct StoredMessage {
    pub id: String,
    pub guild_id: String,
    pub author_id: String,
    pub channel_id: String,
    pub sticker_id: Option<String>,
    pub created_at: i64,
    pub reference_id: Option<String>,
    pub attachment_urls: String,
    pub embeds: String,
    pub components: String,
    pub content: Option<String>,
    pub deleted: bool,
    /// 1 when the embeds and components are as Discord sent them.
    pub format: u8,
    pub author_bot: bool,
}

/// A server's message usage and storage events.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub bytes: i64,
    pub oldest_created_at: Option<i64>,
    pub cleanup_cutoff: Option<i64>,
    pub full_since: Option<i64>,
    pub full_until: Option<i64>,
}

/// What a storage cleanup removed.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub deleted_count: usize,
    pub freed_bytes: i64,
    pub remaining_bytes: i64,
    pub is_target_reached: bool,
}
