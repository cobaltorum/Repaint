//! Stored messages. Only the relay touches them, so everything here asks it.

use std::{collections::HashMap, sync::Arc, time::Duration};

use jiff::{Timestamp, ToSpan};
use repaint_config::tiers::{Limit, StorageKind, Tier};
use repaint_service::{
    Address, info, log,
    protocol::messages::{
        CleanupResult, OP_CLEANUP, OP_DELETE_EXPIRED, OP_GET, OP_MARK_DELETED, OP_RECENT_BY_AUTHOR,
        OP_SEARCH_BY_AUTHOR, OP_SEARCH_CHANNEL, OP_SET_FULL, OP_TAKE_ACTIVE_GUILDS,
        OP_UPDATE_CONTENT, OP_USAGE, StoredMessage, Usage, VERSION,
    },
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use twilight_model::id::{
    Id,
    marker::{MessageMarker, StickerMarker},
};

use crate::{
    app::App,
    lib::{
        error_log::{Problem, Report},
        handling::{Failure, Place},
        plans::queries::guilds_allowed_more,
        settings::Settings,
        socket::{RequestError, Socket},
        utils::{ChannelId, GuildId, MessageId, UserId, created_at},
    },
};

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
    pub async fn usage(&self, guild_id: GuildId) -> Result<Usage, Failure> {
        let found = self.client.usage(&[guild_id]).await?;
        let found = found.into_values().next();
        found.ok_or_else(|| Failure::Other("the relay left the server out".to_owned()))
    }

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

// What's deleted over time, and when a server's storage is full.

const DAY: i64 = 86_400_000;

/// Deletes messages older than each server's plan keeps.
pub async fn delete_expired(app: &App) -> Result<(), Failure> {
    let limit = Limit::MessageAgeDays;
    let mut passes = Vec::new();
    let mut connection = app.database.get().await?;
    for tier in Tier::ALL {
        let age = app.messages.ttl.min((limit.on(tier) * DAY) as f64) as i64;
        passes.push(Expiry {
            created_before: Timestamp::now() - age.milliseconds(),
            except_guild_ids: guilds_allowed_more(&mut connection, limit, tier).await?,
        });
    }
    // Deleting can take minutes, which others may need the connection for.
    drop(connection);

    let client = &app.messages.client;
    let deleted = client.delete_expired(app.shard_count, &passes).await?;
    if deleted > 0 {
        let count = log::plural(deleted, "message", "messages");
        info!("Deleted {count} that expired.");
    }
    Ok(())
}

/// Checks the storage of each server that got messages since the last check, and of each full one.
pub async fn check_storage(app: &App) -> Result<(), Failure> {
    let client = &app.messages.client;
    let guild_ids = client.take_active_guilds(app.shard_count).await?;
    if guild_ids.is_empty() {
        return Ok(());
    }
    let mut usages = client.usage(&guild_ids).await?;
    for guild_id in guild_ids {
        let Some(usage) = usages.remove(&guild_id.to_string()) else {
            continue;
        };
        if let Err(failure) = app.check_message_storage(guild_id, usage).await {
            let operation = "Could not check a guild's message storage.";
            app.report(&failure, operation, Place::server(guild_id));
        }
    }
    Ok(())
}

impl App {
    /// Runs a server's cleanup rule if it's due, and then tells the relay whether its storage is
    /// full. The relay stores nothing more for a full one.
    async fn check_message_storage(
        &self,
        guild_id: GuildId,
        mut usage: Usage,
    ) -> Result<(), Failure> {
        let kind = StorageKind::Messages;
        let client = &self.messages.client;
        let settings = self.settings.guild(guild_id).await?;

        if let Some(plan) = self.cleanup_rules.plan(&settings, kind, usage.bytes) {
            let done = client
                .clean_up(guild_id, plan.target, plan.created_before, plan.takes_newer)
                .await?;
            self.cleanup_rules
                .finish(guild_id, kind, done.remaining_bytes, plan.target);

            let now = client
                .usage(&[guild_id])
                .await?
                .remove(&guild_id.to_string());
            usage =
                now.ok_or_else(|| Failure::Other("the relay left the server out".to_owned()))?;
            let yesterday = Timestamp::now().as_millisecond() - DAY;
            let is_recent = usage
                .cleanup_cutoff
                .is_some_and(|cutoff| cutoff > yesterday);
            if done.deleted_count > 0 && is_recent {
                let operation = "Clean up cached messages.";
                let report = Report::new(guild_id, Problem::StorageCleanupRecent, operation);
                self.errors.record(report);
            }
        }

        let is_full = settings.is_storage_full(kind, usage.bytes);
        let was_full = usage.full_since.is_some() && usage.full_until.is_none();
        if is_full != was_full {
            client.set_full(guild_id, is_full).await?;
            if is_full {
                self.report_full_storage(guild_id, kind);
            }
        }
        Ok(())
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

// The requests the relay answers.

/// How long removing many messages may take.
const REMOVAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Whose messages to find, and which page.
#[derive(Clone, Copy, Debug)]
pub struct AuthorSearch<'a> {
    pub author_ids: &'a [UserId],
    /// Empty for every channel.
    pub channel_ids: &'a [ChannelId],
    /// Only messages older than this one.
    pub before_id: Option<MessageId>,
    /// Only messages newer than this one.
    pub after_id: Option<MessageId>,
    pub limit: u32,
}

/// Which of a channel's messages to find.
#[derive(Clone, Copy, Debug)]
pub struct ChannelSearch {
    pub channel_id: ChannelId,
    pub author_id: Option<UserId>,
    /// The oldest message to include, or none for the newest ones.
    pub from_id: Option<MessageId>,
    /// Only messages older than this one.
    pub before_id: MessageId,
    pub limit: u32,
}

/// Messages that are too old, except in servers that keep them longer.
#[derive(Clone, Debug)]
pub struct Expiry {
    pub created_before: Timestamp,
    /// Their IDs, as the main database has them.
    pub except_guild_ids: Vec<String>,
}

pub struct Client {
    socket: Socket,
    patience: Duration,
}

impl Client {
    pub fn new(address: Address) -> Result<Self, String> {
        Ok(Self {
            socket: Socket::new("relay", address, VERSION),
            patience: request_timeout()?,
        })
    }

    pub async fn connect(&self) -> Result<(), RequestError> {
        self.socket.connect().await
    }

    pub async fn get(
        &self,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> Result<Vec<StoredMessage>, RequestError> {
        self.ask(OP_GET, &(text(guild_id), texts(ids))).await
    }

    pub async fn recent_by_author(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        author_id: UserId,
        limit: u32,
    ) -> Result<Vec<StoredMessage>, RequestError> {
        let request = (text(guild_id), text(channel_id), text(author_id), limit);
        self.ask(OP_RECENT_BY_AUTHOR, &request).await
    }

    pub async fn search_by_author(
        &self,
        guild_id: GuildId,
        search: &AuthorSearch<'_>,
    ) -> Result<Vec<StoredMessage>, RequestError> {
        let request = (
            text(guild_id),
            texts(search.author_ids),
            texts(search.channel_ids),
            search.before_id.map(text),
            search.after_id.map(text),
            search.limit,
        );
        self.ask(OP_SEARCH_BY_AUTHOR, &request).await
    }

    pub async fn search_channel(
        &self,
        guild_id: GuildId,
        search: &ChannelSearch,
    ) -> Result<Vec<StoredMessage>, RequestError> {
        let request = (
            text(guild_id),
            text(search.channel_id),
            search.author_id.map(text),
            search.from_id.map(text),
            text(search.before_id),
            search.limit,
        );
        self.ask(OP_SEARCH_CHANNEL, &request).await
    }

    pub async fn update_content(
        &self,
        guild_id: GuildId,
        id: MessageId,
        content: &str,
    ) -> Result<(), RequestError> {
        let request = (text(guild_id), text(id), content);
        self.ask(OP_UPDATE_CONTENT, &request).await
    }

    pub async fn mark_deleted(
        &self,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> Result<(), RequestError> {
        self.ask(OP_MARK_DELETED, &(text(guild_id), texts(ids)))
            .await
    }

    /// Removes messages that are too old, from the lowest plan up.
    ///
    /// # Returns
    ///
    /// How many were removed.
    pub async fn delete_expired(
        &self,
        shard_count: u32,
        passes: &[Expiry],
    ) -> Result<u64, RequestError> {
        let shard_ids: Vec<u32> = (0..shard_count).collect();
        let passes: Vec<_> = passes
            .iter()
            .map(|pass| (pass.created_before.as_millisecond(), &pass.except_guild_ids))
            .collect();
        let request = (shard_ids, passes);
        self.socket
            .request(OP_DELETE_EXPIRED, &request, REMOVAL_TIMEOUT)
            .await
    }

    /// Gets how much servers store, by their ID.
    pub async fn usage(&self, ids: &[GuildId]) -> Result<HashMap<String, Usage>, RequestError> {
        self.ask(OP_USAGE, &(texts(ids),)).await
    }

    /// Removes a server's oldest messages until it stores little enough.
    ///
    /// # Arguments
    ///
    /// * `created_before` - Only messages older than this, or none for any.
    /// * `goes_further` - Whether newer ones are removed too when that isn't enough.
    pub async fn clean_up(
        &self,
        guild_id: GuildId,
        target_bytes: i64,
        created_before: Option<Timestamp>,
        goes_further: bool,
    ) -> Result<CleanupResult, RequestError> {
        let before = created_before.map(Timestamp::as_millisecond);
        let request = (text(guild_id), target_bytes, before, goes_further);
        self.socket
            .request(OP_CLEANUP, &request, REMOVAL_TIMEOUT)
            .await
    }

    /// Records that a server's storage filled up, so nothing more is stored, or has room again.
    pub async fn set_full(&self, guild_id: GuildId, is_full: bool) -> Result<(), RequestError> {
        let request = (text(guild_id), is_full, Timestamp::now().as_millisecond());
        self.ask(OP_SET_FULL, &request).await
    }

    /// Takes the servers that got messages since the last time, and the full ones.
    pub async fn take_active_guilds(&self, shard_count: u32) -> Result<Vec<GuildId>, RequestError> {
        let shard_ids: Vec<u32> = (0..shard_count).collect();
        let ids: Vec<String> = self.ask(OP_TAKE_ACTIVE_GUILDS, &(shard_ids,)).await?;
        Ok(ids.iter().filter_map(|id| id.parse().ok()).collect())
    }

    async fn ask<Reply: DeserializeOwned>(
        &self,
        opcode: u8,
        request: &impl Serialize,
    ) -> Result<Reply, RequestError> {
        self.socket.request(opcode, request, self.patience).await
    }
}

fn text(id: impl ToString) -> String {
    id.to_string()
}

fn texts(ids: &[impl ToString]) -> Vec<String> {
    ids.iter().map(ToString::to_string).collect()
}
