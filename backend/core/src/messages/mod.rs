//! Stored messages. Only the relay touches them, so everything here asks it.

mod client;

use std::{sync::Arc, time::Duration};

use jiff::{Timestamp, ToSpan};
use repaint_config::tiers::{Limit, Tier};
use repaint_service::{Address, protocol::messages::StoredMessage};
use serde_json::Value;
use twilight_model::id::{
    Id,
    marker::{MessageMarker, StickerMarker},
};

use crate::{
    ids::{ChannelId, GuildId, MessageId, UserId, created_at},
    settings::Settings,
    socket::RequestError,
};
use client::Client;
pub use client::{AuthorSearch, ChannelSearch};

/// The most messages one lookup may name.
const MAX_LOOKUP: usize = 1_000;

/// A stored message.
#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub id: MessageId,
    pub guild_id: GuildId,
    pub author_id: UserId,
    /// Whether a bot or webhook sent it.
    pub is_by_bot: bool,
    pub channel_id: ChannelId,
    pub sticker_id: Option<Id<StickerMarker>>,
    pub created_at: Timestamp,
    /// The message it replies to.
    pub reference_id: Option<MessageId>,
    pub attachment_urls: Vec<String>,
    /// As Discord sent them.
    pub embeds: Vec<Value>,
    pub components: Vec<Value>,
    pub content: Option<String>,
    pub is_deleted: bool,
}

/// Servers' stored messages. Each server only sees messages as old as its plan allows, even
/// before the relay removes the rest.
pub struct Messages {
    client: Client,
    settings: Arc<Settings>,
    /// The longest any message is kept, in milliseconds.
    ttl: f64,
}

impl Messages {
    /// # Arguments
    ///
    /// * `ttl` - The longest any message is kept, in milliseconds.
    pub fn new(settings: Arc<Settings>, ttl: f64) -> Result<Self, String> {
        Self::at(Address::read("messages"), settings, ttl)
    }

    pub fn at(address: Address, settings: Arc<Settings>, ttl: f64) -> Result<Self, String> {
        Ok(Self {
            client: Client::new(address)?,
            settings,
            ttl,
        })
    }

    /// Connects to the relay.
    ///
    /// # Errors
    ///
    /// Returns an error when it can't be reached or has another version.
    pub async fn connect(&self) -> Result<(), RequestError> {
        self.client.connect().await
    }

    pub async fn get(
        &self,
        guild_id: GuildId,
        id: MessageId,
    ) -> Result<Option<Message>, RequestError> {
        Ok(self.get_many(guild_id, &[id]).await?.pop())
    }

    /// Gets the messages that are stored, in no particular order.
    pub async fn get_many(
        &self,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> Result<Vec<Message>, RequestError> {
        let mut ids = ids.to_vec();
        ids.sort_unstable();
        ids.dedup();

        let mut found = Vec::new();
        for ids in ids.chunks(MAX_LOOKUP) {
            found.extend(self.client.get(guild_id, ids).await?);
        }
        Ok(self.visible(guild_id, found).await)
    }

    /// Gets an author's newest messages in a channel that aren't deleted.
    pub async fn recent_by_author(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        author_id: UserId,
        limit: u32,
    ) -> Result<Vec<Message>, RequestError> {
        let client = &self.client;
        let found = client
            .recent_by_author(guild_id, channel_id, author_id, limit)
            .await?;
        Ok(self.visible(guild_id, found).await)
    }

    /// Gets one page of some authors' messages, newest first.
    pub async fn search_by_author(
        &self,
        guild_id: GuildId,
        search: &AuthorSearch<'_>,
    ) -> Result<Vec<Message>, RequestError> {
        let found = self.client.search_by_author(guild_id, search).await?;
        Ok(self.visible(guild_id, found).await)
    }

    /// Gets a channel's messages that aren't deleted.
    pub async fn search_channel(
        &self,
        guild_id: GuildId,
        search: &ChannelSearch,
    ) -> Result<Vec<Message>, RequestError> {
        let found = self.client.search_channel(guild_id, search).await?;
        Ok(self.visible(guild_id, found).await)
    }

    /// Replaces a message's text after it was edited.
    pub async fn update_content(
        &self,
        guild_id: GuildId,
        id: MessageId,
        content: &str,
    ) -> Result<(), RequestError> {
        self.client.update_content(guild_id, id, content).await
    }

    /// Explains why a message isn't stored, for the log of its deletion or edit.
    pub async fn describe_missing(&self, guild_id: GuildId, id: MessageId) -> &'static str {
        const MISSING: &str = "The original message wasn't cached.";
        let sent = created_at(id);
        if sent < self.oldest(guild_id).await.as_millisecond() {
            return MISSING;
        }
        let usage = self.client.usage(&[guild_id]).await.unwrap_or_default();
        let Some(usage) = usage.get(&guild_id.to_string()) else {
            return MISSING;
        };
        if usage.cleanup_cutoff.is_some_and(|cutoff| sent <= cutoff) {
            return "The original message wasn't cached (removed by storage cleanup).";
        }
        let was_full = usage.full_since.is_some_and(|since| sent >= since)
            && usage.full_until.is_none_or(|until| sent <= until);
        if was_full {
            "The original message wasn't cached (storage was full)."
        } else {
            MISSING
        }
    }

    /// Marks messages as deleted. They stay stored until they expire.
    pub async fn mark_deleted(
        &self,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> Result<(), RequestError> {
        if ids.is_empty() {
            return Ok(());
        }
        self.client.mark_deleted(guild_id, ids).await
    }

    /// Reads messages, leaving out those that are too old for the server's plan.
    async fn visible(&self, guild_id: GuildId, found: Vec<StoredMessage>) -> Vec<Message> {
        if found.is_empty() {
            return Vec::new();
        }
        let oldest = self.oldest(guild_id).await;
        found
            .into_iter()
            .filter_map(read)
            .filter(|message| message.created_at >= oldest)
            .collect()
    }

    /// Gets when the oldest message a server can still see was sent.
    async fn oldest(&self, guild_id: GuildId) -> Timestamp {
        // Without settings, the lowest plan's is the only age every server is allowed.
        let days = match self.settings.guild(guild_id).await {
            Ok(settings) => settings.limit(Limit::MessageAgeDays),
            Err(_) => Limit::MessageAgeDays.on(Tier::default()),
        };
        let age = (days as f64 * 86_400_000.0).min(self.ttl) as i64;
        Timestamp::now()
            .checked_sub(age.milliseconds())
            .unwrap_or(Timestamp::MIN)
    }
}

/// Reads a message as the relay sends it, or none when an ID or time isn't one.
fn read(stored: StoredMessage) -> Option<Message> {
    // Those the TypeScript version fetched itself are in its own format. It hasn't stored any in
    // longer than messages are kept, so only their embeds and components are left out.
    let list = |json: &str| match stored.format {
        1 => serde_json::from_str(json).unwrap_or_default(),
        _ => Vec::new(),
    };

    Some(Message {
        embeds: list(&stored.embeds),
        components: list(&stored.components),
        id: stored.id.parse().ok()?,
        guild_id: stored.guild_id.parse().ok()?,
        author_id: stored.author_id.parse().ok()?,
        is_by_bot: stored.author_bot,
        channel_id: stored.channel_id.parse().ok()?,
        sticker_id: stored.sticker_id.and_then(|id| id.parse().ok()),
        created_at: Timestamp::from_millisecond(stored.created_at).ok()?,
        reference_id: stored
            .reference_id
            .and_then(|id| id.parse::<Id<MessageMarker>>().ok()),
        attachment_urls: serde_json::from_str(&stored.attachment_urls).unwrap_or_default(),
        content: stored.content,
        is_deleted: stored.deleted,
    })
}

/// Reads how long most requests may take.
fn request_timeout() -> Result<Duration, String> {
    let milliseconds =
        repaint_service::environment::number("MESSAGES_REQUEST_TIMEOUT_MS", 5_000, 10, 600_000)?;
    Ok(Duration::from_millis(milliseconds))
}
