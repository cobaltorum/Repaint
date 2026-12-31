//! The requests the relay answers.

use std::{collections::HashMap, time::Duration};

use jiff::Timestamp;
use repaint_service::{
    Address,
    protocol::messages::{
        CleanupResult, OP_CLEANUP, OP_DELETE_EXPIRED, OP_GET, OP_MARK_DELETED, OP_RECENT_BY_AUTHOR,
        OP_SEARCH_BY_AUTHOR, OP_SEARCH_CHANNEL, OP_SET_FULL, OP_TAKE_ACTIVE_GUILDS,
        OP_UPDATE_CONTENT, OP_USAGE, StoredMessage, Usage, VERSION,
    },
};
use serde::{Serialize, de::DeserializeOwned};

use crate::{
    ids::{ChannelId, GuildId, MessageId, UserId},
    messages::request_timeout,
    socket::{RequestError, Socket},
};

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
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            socket: Socket::new("relay", Address::read("messages"), VERSION),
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
