//! What's read and written in the messages database for one shard.

use std::collections::{BTreeMap, HashSet};

use diesel::{
    ExpressionMethods, Insertable, OptionalExtension, QueryDsl, Queryable, Selectable,
    SelectableHelper, dsl::sql, sql_types, upsert::excluded,
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use serde::Serialize;

use crate::{
    messages::{
        database::{Database, DatabaseError, create_day, day_of},
        events::{MessageEvent, NewMessage, created_at},
    },
    stream::StreamId,
};

/// The bytes a message counts for beyond its text: its IDs and index entries.
const ROW_OVERHEAD_BYTES: usize = 96;

/// The most messages one statement inserts. PostgreSQL takes at most 65,535 values at once.
const INSERT_CHUNK_SIZE: usize = 2_000;

diesel::table! {
    messages (id) {
        id -> BigInt,
        guild_id -> BigInt,
        author_id -> BigInt,
        channel_id -> BigInt,
        sticker_id -> Nullable<BigInt>,
        reference_id -> Nullable<BigInt>,
        author_bot -> Bool,
        deleted -> Bool,
        format -> SmallInt,
        size -> Integer,
        attachment_urls -> Text,
        embeds -> Text,
        components -> Text,
        content -> Nullable<Text>,
    }
}

diesel::table! {
    guild_usage (guild_id) {
        guild_id -> BigInt,
        bytes -> BigInt,
    }
}

diesel::table! {
    guild_storage_events (guild_id) {
        guild_id -> BigInt,
        cleanup_cutoff -> Nullable<BigInt>,
        full_since -> Nullable<BigInt>,
        full_until -> Nullable<BigInt>,
    }
}

diesel::table! {
    stream_positions (shard_id) {
        shard_id -> Integer,
        stream_id -> Text,
    }
}

/// A message as it's stored.
#[derive(Insertable, Queryable, Selectable)]
#[diesel(table_name = messages)]
struct Row {
    id: i64,
    guild_id: i64,
    author_id: i64,
    channel_id: i64,
    sticker_id: Option<i64>,
    reference_id: Option<i64>,
    author_bot: bool,
    deleted: bool,
    format: i16,
    size: i32,
    attachment_urls: String,
    embeds: String,
    components: String,
    content: Option<String>,
}

impl From<NewMessage> for Row {
    fn from(message: NewMessage) -> Self {
        let attachment_urls = storable(message.attachment_urls);
        let embeds = storable(message.embeds);
        let components = storable(message.components);
        let content = message.content.map(storable);
        let size = ROW_OVERHEAD_BYTES
            + attachment_urls.len()
            + embeds.len()
            + components.len()
            + content.as_ref().map_or(0, String::len);

        Self {
            id: message.id,
            guild_id: message.guild_id,
            author_id: message.author_id,
            channel_id: message.channel_id,
            sticker_id: message.sticker_id,
            reference_id: message.reference_id,
            author_bot: message.author_bot,
            deleted: message.deleted,
            format: message.format.into(),
            size: i32::try_from(size).unwrap_or(i32::MAX),
            attachment_urls,
            embeds,
            components,
            content,
        }
    }
}

/// Removes the zero character, the only one PostgreSQL refuses.
fn storable(mut text: String) -> String {
    if text.contains('\0') {
        text.retain(|character| character != '\0');
    }
    text
}

/// A stored message as the core receives it.
#[derive(Clone, Debug, PartialEq, Serialize)]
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
    pub format: i16,
    pub author_bot: bool,
}

impl From<Row> for StoredMessage {
    fn from(row: Row) -> Self {
        Self {
            id: row.id.to_string(),
            guild_id: row.guild_id.to_string(),
            author_id: row.author_id.to_string(),
            channel_id: row.channel_id.to_string(),
            sticker_id: row.sticker_id.map(|id| id.to_string()),
            created_at: created_at(row.id),
            reference_id: row.reference_id.map(|id| id.to_string()),
            attachment_urls: row.attachment_urls,
            embeds: row.embeds,
            components: row.components,
            content: row.content,
            deleted: row.deleted,
            format: row.format,
            author_bot: row.author_bot,
        }
    }
}

/// How much a server stores, and why its messages may be missing.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub bytes: i64,
    pub oldest_created_at: Option<i64>,
    pub cleanup_cutoff: Option<i64>,
    pub full_since: Option<i64>,
    pub full_until: Option<i64>,
}

/// Which authors' messages to find, where, and between which IDs.
pub struct AuthorSearch {
    pub guild_id: i64,
    pub author_ids: Vec<i64>,
    /// The channels to search, or empty for every channel.
    pub channel_ids: Vec<i64>,
    pub before_id: Option<i64>,
    pub after_id: Option<i64>,
    pub limit: u32,
}

/// Which of a channel's messages to find.
pub struct ChannelSearch {
    pub guild_id: i64,
    pub channel_id: i64,
    /// Whose messages, or none for everyone's.
    pub author_id: Option<i64>,
    /// The first message, included, or none for the newest ones.
    pub from_id: Option<i64>,
    /// The message to stop before.
    pub before_id: i64,
    pub limit: u32,
}

/// One shard's messages.
pub struct Store {
    database: Database,
    shard_id: u32,
    shard_count: u32,

    /// Servers whose storage is full. Their new messages aren't stored until it frees up.
    full_guilds: HashSet<i64>,

    /// Servers that received messages since the core last asked.
    active_guilds: HashSet<i64>,

    /// The days known to have a place for their messages.
    days: HashSet<i64>,
}

impl Store {
    pub fn new(database: Database, shard_id: u32, shard_count: u32) -> Self {
        Self {
            database,
            shard_id,
            shard_count,
            full_guilds: HashSet::new(),
            active_guilds: HashSet::new(),
            days: HashSet::new(),
        }
    }

    /// Forgets the connection after a failure, so the next request makes a new one.
    pub fn disconnect(&mut self) {
        self.database.disconnect();
        // One of the days may have expired and been dropped since.
        self.days.clear();
    }

    /// Loads which servers are full, and the last stream entry the stored messages cover.
    pub async fn load(&mut self) -> Result<Option<StreamId>, DatabaseError> {
        let (shard_id, shard_count) = (self.shard_id, self.shard_count);

        let connection = self.database.connection().await?;
        let position: Option<String> = stream_positions::table
            .find(shard_id as i32)
            .select(stream_positions::stream_id)
            .first(connection)
            .await
            .optional()?;
        let full: Vec<i64> = guild_storage_events::table
            .filter(guild_storage_events::full_since.is_not_null())
            .filter(guild_storage_events::full_until.is_null())
            .select(guild_storage_events::guild_id)
            .load(connection)
            .await?;

        self.full_guilds = full
            .into_iter()
            .filter(|guild_id| shard_of(*guild_id, shard_count) == shard_id)
            .collect();
        Ok(position.as_deref().and_then(StreamId::parse))
    }

    /// Saves what happened to messages, together with the stream entry it goes up to.
    ///
    /// # Returns
    ///
    /// How many messages were new.
    pub async fn save(
        &mut self,
        events: Vec<MessageEvent>,
        position: StreamId,
    ) -> Result<usize, DatabaseError> {
        let mut created = Vec::new();
        let mut deleted = Vec::new();

        for event in events {
            match event {
                MessageEvent::Created(message) => created.push(message),
                MessageEvent::Deleted {
                    guild_id,
                    message_ids,
                } => deleted.extend(message_ids.into_iter().map(|id| (id, guild_id))),
            }
        }

        self.write(created, &deleted, Some(position)).await
    }

    /// Stores messages the core fetched itself, skipping ones already stored.
    ///
    /// # Returns
    ///
    /// How many were new.
    pub async fn insert(&mut self, messages: Vec<NewMessage>) -> Result<usize, DatabaseError> {
        self.write(messages, &[], None).await
    }

    async fn write(
        &mut self,
        messages: Vec<NewMessage>,
        deleted: &[(i64, i64)],
        position: Option<StreamId>,
    ) -> Result<usize, DatabaseError> {
        let rows: Vec<Row> = messages
            .into_iter()
            .filter(|message| !self.full_guilds.contains(&message.guild_id))
            .map(Row::from)
            .collect();
        let shard_id = self.shard_id as i32;
        let connection = self.database.connection().await?;

        for day in rows.iter().map(|row| day_of(row.id)) {
            if self.days.insert(day) {
                create_day(connection, day).await?;
            }
        }

        let stored = connection
            .transaction::<_, diesel::result::Error, _>(async |connection| {
                let mut stored: Vec<(i64, i32)> = Vec::new();
                for chunk in rows.chunks(INSERT_CHUNK_SIZE) {
                    stored.extend(
                        diesel::insert_into(messages::table)
                            .values(chunk)
                            .on_conflict_do_nothing()
                            .returning((messages::guild_id, messages::size))
                            .load::<(i64, i32)>(connection)
                            .await?,
                    );
                }
                if !deleted.is_empty() {
                    mark_gone(connection, deleted).await?;
                }
                let sizes = stored
                    .iter()
                    .map(|(guild, size)| (*guild, i64::from(*size)));
                add_usage(connection, sizes).await?;
                if let Some(position) = position {
                    save_position(connection, shard_id, position).await?;
                }
                Ok(stored)
            })
            .await?;

        self.active_guilds
            .extend(stored.iter().map(|(guild_id, _)| guild_id));
        Ok(stored.len())
    }

    /// Gets the stored messages among some IDs.
    pub async fn get(
        &mut self,
        guild_id: i64,
        message_ids: Vec<i64>,
    ) -> Result<Vec<StoredMessage>, DatabaseError> {
        let connection = self.database.connection().await?;
        let rows = messages::table
            .filter(messages::id.eq_any(message_ids))
            .filter(messages::guild_id.eq(guild_id))
            .select(Row::as_select())
            .load(connection)
            .await?;

        Ok(rows.into_iter().map(StoredMessage::from).collect())
    }

    /// Gets an author's newest messages in a channel that aren't deleted, newest first.
    pub async fn recent_by_author(
        &mut self,
        guild_id: i64,
        channel_id: i64,
        author_id: i64,
        limit: u32,
    ) -> Result<Vec<StoredMessage>, DatabaseError> {
        self.search_channel(ChannelSearch {
            guild_id,
            channel_id,
            author_id: Some(author_id),
            from_id: None,
            before_id: i64::MAX,
            limit,
        })
        .await
    }

    /// Gets some authors' messages between two IDs, newest first, including deleted ones.
    ///
    /// Each author is read on their own, newest first through an index, and the results are
    /// merged. One query over every author would sort all their messages for every page.
    pub async fn search_by_author(
        &mut self,
        search: AuthorSearch,
    ) -> Result<Vec<StoredMessage>, DatabaseError> {
        let connection = self.database.connection().await?;
        let mut found: Vec<Row> = Vec::new();

        for author_id in &search.author_ids {
            let mut query = messages::table
                .filter(messages::author_id.eq(author_id))
                .filter(messages::guild_id.eq(search.guild_id))
                .filter(messages::id.lt(search.before_id.unwrap_or(i64::MAX)))
                .filter(messages::id.gt(search.after_id.unwrap_or(0)))
                .order(messages::id.desc())
                .limit(search.limit.into())
                .select(Row::as_select())
                .into_boxed();
            if !search.channel_ids.is_empty() {
                query = query.filter(messages::channel_id.eq_any(&search.channel_ids));
            }
            found.extend(query.load(connection).await?);
        }

        found.sort_unstable_by_key(|row| std::cmp::Reverse(row.id));
        found.truncate(search.limit as usize);
        Ok(found.into_iter().map(StoredMessage::from).collect())
    }

    /// Gets a channel's messages that aren't deleted: from one on, oldest first, or the newest
    /// ones, newest first.
    pub async fn search_channel(
        &mut self,
        search: ChannelSearch,
    ) -> Result<Vec<StoredMessage>, DatabaseError> {
        let connection = self.database.connection().await?;
        let mut query = messages::table
            .filter(messages::channel_id.eq(search.channel_id))
            .filter(messages::guild_id.eq(search.guild_id))
            // Written as the indexes have it, or they wouldn't be used.
            .filter(sql::<sql_types::Bool>("NOT deleted"))
            .filter(messages::id.lt(search.before_id))
            .limit(search.limit.into())
            .select(Row::as_select())
            .into_boxed();
        if let Some(author_id) = search.author_id {
            query = query.filter(messages::author_id.eq(author_id));
        }
        query = match search.from_id {
            Some(from_id) => query
                .filter(messages::id.ge(from_id))
                .order(messages::id.asc()),
            None => query.order(messages::id.desc()),
        };

        let rows = query.load(connection).await?;
        Ok(rows.into_iter().map(StoredMessage::from).collect())
    }

    /// Replaces a message's text, when it's stored.
    pub async fn update_content(
        &mut self,
        guild_id: i64,
        message_id: i64,
        content: String,
    ) -> Result<(), DatabaseError> {
        let content = storable(content);
        let connection = self.database.connection().await?;

        connection
            .transaction::<_, diesel::result::Error, _>(async |connection| {
                let message = messages::table
                    .filter(messages::id.eq(message_id))
                    .filter(messages::guild_id.eq(guild_id));
                let old: Option<(i32, Option<String>)> = message
                    .select((messages::size, messages::content))
                    .for_update()
                    .first(connection)
                    .await
                    .optional()?;
                let Some((old_size, old_content)) = old else {
                    return Ok(());
                };

                let growth = content.len() as i64 - old_content.map_or(0, |old| old.len()) as i64;
                let size = i32::try_from(i64::from(old_size) + growth).unwrap_or(i32::MAX);
                diesel::update(message)
                    .set((messages::content.eq(&content), messages::size.eq(size)))
                    .execute(connection)
                    .await?;
                add_usage(connection, [(guild_id, growth)]).await
            })
            .await?;
        Ok(())
    }

    /// Marks messages as deleted, those that are stored.
    pub async fn mark_deleted(
        &mut self,
        guild_id: i64,
        message_ids: Vec<i64>,
    ) -> Result<(), DatabaseError> {
        let gone: Vec<(i64, i64)> = message_ids.into_iter().map(|id| (id, guild_id)).collect();

        mark_gone(self.database.connection().await?, &gone).await?;
        Ok(())
    }

    /// Gets how much some servers store.
    pub async fn usage(&mut self, guild_ids: Vec<i64>) -> Result<Vec<(i64, Usage)>, DatabaseError> {
        let connection = self.database.connection().await?;
        let mut found = Vec::with_capacity(guild_ids.len());
        for guild_id in &guild_ids {
            let bytes: Option<i64> = guild_usage::table
                .find(guild_id)
                .select(guild_usage::bytes)
                .first(connection)
                .await
                .optional()?;
            let oldest: Option<i64> = messages::table
                .filter(messages::guild_id.eq(guild_id))
                .order(messages::id.asc())
                .select(messages::id)
                .first(connection)
                .await
                .optional()?;
            let events: Option<(Option<i64>, Option<i64>, Option<i64>)> =
                guild_storage_events::table
                    .find(guild_id)
                    .select((
                        guild_storage_events::cleanup_cutoff,
                        guild_storage_events::full_since,
                        guild_storage_events::full_until,
                    ))
                    .first(connection)
                    .await
                    .optional()?;
            let (cleanup_cutoff, full_since, full_until) = events.unwrap_or_default();

            found.push((
                *guild_id,
                Usage {
                    bytes: bytes.unwrap_or(0),
                    oldest_created_at: oldest.map(created_at),
                    cleanup_cutoff,
                    full_since,
                    full_until,
                },
            ));
        }
        Ok(found)
    }

    /// Records that a server's storage filled up or stopped being full.
    pub async fn set_full(
        &mut self,
        guild_id: i64,
        is_full: bool,
        at: i64,
    ) -> Result<(), DatabaseError> {
        let connection = self.database.connection().await?;

        if is_full {
            diesel::insert_into(guild_storage_events::table)
                .values((
                    guild_storage_events::guild_id.eq(guild_id),
                    guild_storage_events::full_since.eq(at),
                ))
                .on_conflict(guild_storage_events::guild_id)
                .do_update()
                .set((
                    guild_storage_events::full_since.eq(at),
                    guild_storage_events::full_until.eq(None::<i64>),
                ))
                .execute(connection)
                .await?;
            self.full_guilds.insert(guild_id);
        } else {
            diesel::update(guild_storage_events::table.find(guild_id))
                .set(guild_storage_events::full_until.eq(at))
                .execute(connection)
                .await?;
            self.full_guilds.remove(&guild_id);
        }
        Ok(())
    }

    /// Takes the servers that received messages since the last call, and the full ones, whose
    /// storage the core checks again until it frees up.
    pub fn take_active_guilds(&mut self) -> Vec<i64> {
        let mut guilds = std::mem::take(&mut self.active_guilds);

        guilds.extend(&self.full_guilds);
        guilds.into_iter().collect()
    }
}

/// Gets the shard a server belongs to, by Discord's own formula.
pub fn shard_of(guild_id: i64, shard_count: u32) -> u32 {
    ((guild_id as u64 >> 22) % u64::from(shard_count)) as u32
}

/// Marks messages as deleted, those that are stored, by their ID and server.
async fn mark_gone(
    connection: &mut AsyncPgConnection,
    messages: &[(i64, i64)],
) -> diesel::QueryResult<()> {
    let (ids, guild_ids): (Vec<i64>, Vec<i64>) = messages.iter().copied().unzip();

    diesel::sql_query(
        "UPDATE messages SET deleted = true
         FROM unnest($1, $2) AS gone (id, guild_id)
         WHERE messages.id = gone.id AND messages.guild_id = gone.guild_id",
    )
    .bind::<sql_types::Array<sql_types::BigInt>, _>(ids)
    .bind::<sql_types::Array<sql_types::BigInt>, _>(guild_ids)
    .execute(connection)
    .await?;
    Ok(())
}

async fn save_position(
    connection: &mut AsyncPgConnection,
    shard_id: i32,
    position: StreamId,
) -> diesel::QueryResult<()> {
    diesel::insert_into(stream_positions::table)
        .values((
            stream_positions::shard_id.eq(shard_id),
            stream_positions::stream_id.eq(position.to_string()),
        ))
        .on_conflict(stream_positions::shard_id)
        .do_update()
        .set(stream_positions::stream_id.eq(excluded(stream_positions::stream_id)))
        .execute(connection)
        .await?;
    Ok(())
}

/// Adds to what servers store, or takes away from it.
pub async fn add_usage(
    connection: &mut AsyncPgConnection,
    changes: impl IntoIterator<Item = (i64, i64)>,
) -> diesel::QueryResult<()> {
    // Always in the same order, so two transactions can't wait for each other.
    let mut by_guild: BTreeMap<i64, i64> = BTreeMap::new();
    for (guild_id, bytes) in changes {
        *by_guild.entry(guild_id).or_default() += bytes;
    }
    if by_guild.is_empty() {
        return Ok(());
    }

    let (guild_ids, bytes): (Vec<i64>, Vec<i64>) = by_guild.into_iter().unzip();
    diesel::sql_query(
        "INSERT INTO guild_usage AS stored (guild_id, bytes)
         SELECT * FROM unnest($1, $2)
         ON CONFLICT (guild_id) DO UPDATE SET bytes = greatest(0, stored.bytes + excluded.bytes)",
    )
    .bind::<sql_types::Array<sql_types::BigInt>, _>(&guild_ids)
    .bind::<sql_types::Array<sql_types::BigInt>, _>(&bytes)
    .execute(connection)
    .await?;
    Ok(())
}
