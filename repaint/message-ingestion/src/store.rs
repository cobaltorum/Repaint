//! One shard's SQLite file.
//!
//! The schema and statements match the bot's former `MessageStoreWorker`, so files it wrote are
//! reused. Version 4 adds the `format` column and the stream cursor.

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use std::{collections::HashSet, path::Path};

use crate::{
    gateway::{GatewayEvent, NewMessage, StreamId},
    log::info,
};

/// The most rows one expiry statement removes, so lookups can run between chunks.
pub const EXPIRY_CHUNK_SIZE: usize = 2_000;

/// The most rows one cleanup statement removes from a guild, so lookups can run between chunks.
pub const CLEANUP_CHUNK_SIZE: usize = 500;

/// The bytes one row counts for beyond its text columns: its IDs, timestamps, and index entries.
const ROW_OVERHEAD_BYTES: u32 = 96;

/// Builds the SQL expression for a row's approximate size in bytes.
fn row_size(row: &str) -> String {
    format!(
        "({ROW_OVERHEAD_BYTES} + length(CAST({row}.attachment_urls AS BLOB)) + length(CAST({row}.embeds AS BLOB)) + length(CAST({row}.components AS BLOB)) + length(CAST(coalesce({row}.content, '') AS BLOB)))"
    )
}

/// The schema changes in order. A file's `user_version` counts how many it has applied.
fn migrations() -> Vec<String> {
    vec![
        "
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY,
            guild_id INTEGER NOT NULL,
            author_id INTEGER NOT NULL,
            channel_id INTEGER NOT NULL,
            sticker_id INTEGER,
            created_at INTEGER NOT NULL,
            reference_id INTEGER,
            attachment_urls TEXT NOT NULL,
            embeds TEXT NOT NULL,
            components TEXT NOT NULL,
            content TEXT,
            deleted INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX messages_recent_by_author
            ON messages (channel_id, author_id, created_at)
            WHERE deleted = 0;

        CREATE INDEX messages_created_at ON messages (created_at);
        "
        .to_owned(),
        // Searches go through an author's messages from newest to oldest.
        "CREATE INDEX messages_by_author ON messages (author_id, id);".to_owned(),
        // Storage quotas: each guild's usage is kept up to date by triggers, cleanup removes a
        // guild's oldest messages through the new index, and storage events explain missing ones.
        format!(
            "
            CREATE INDEX messages_by_guild_age ON messages (guild_id, created_at);

            CREATE TABLE guild_usage (
                guild_id INTEGER PRIMARY KEY,
                bytes INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE guild_storage_events (
                guild_id INTEGER PRIMARY KEY,
                cleanup_cutoff INTEGER,
                full_since INTEGER,
                full_until INTEGER
            );

            INSERT INTO guild_usage (guild_id, bytes)
                SELECT guild_id, sum({messages}) FROM messages GROUP BY guild_id;

            CREATE TRIGGER messages_usage_insert AFTER INSERT ON messages BEGIN
                INSERT OR IGNORE INTO guild_usage (guild_id, bytes) VALUES (NEW.guild_id, 0);
                UPDATE guild_usage SET bytes = bytes + {new} WHERE guild_id = NEW.guild_id;
            END;

            CREATE TRIGGER messages_usage_delete AFTER DELETE ON messages BEGIN
                UPDATE guild_usage SET bytes = max(0, bytes - {old}) WHERE guild_id = OLD.guild_id;
            END;

            CREATE TRIGGER messages_usage_update AFTER UPDATE OF content ON messages BEGIN
                UPDATE guild_usage SET bytes = max(0, bytes + {new} - {old})
                    WHERE guild_id = NEW.guild_id;
            END;
            ",
            messages = row_size("messages"),
            new = row_size("NEW"),
            old = row_size("OLD"),
        ),
        // Messages from the gateway keep Discord's raw embeds and components (format 1), and the
        // stream cursor is saved with the messages it covers.
        "
        ALTER TABLE messages ADD COLUMN format INTEGER NOT NULL DEFAULT 0;

        CREATE TABLE stream_cursor (
            id INTEGER PRIMARY KEY CHECK (id = 0),
            stream_id TEXT NOT NULL
        );
        "
        .to_owned(),
        // Whether a bot or a webhook sent it, so logs can leave bots out.
        "ALTER TABLE messages ADD COLUMN author_bot INTEGER NOT NULL DEFAULT 0;".to_owned(),
        // Purges go through a channel's messages by age.
        "CREATE INDEX messages_by_channel ON messages (channel_id, id) WHERE deleted = 0;"
            .to_owned(),
    ]
}

/// A stored message as the bot receives it.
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
    pub format: u8,
    pub author_bot: bool,
}

/// A guild's message usage and storage events.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub bytes: i64,
    pub oldest_created_at: Option<i64>,
    pub cleanup_cutoff: Option<i64>,
    pub full_since: Option<i64>,
    pub full_until: Option<i64>,
}

/// An author search: which authors and channels, and the ID bounds of one page.
pub struct AuthorSearch {
    pub guild_id: i64,
    /// The authors whose messages are searched. Must not be empty.
    pub author_ids: Vec<i64>,
    /// The channels to search, or empty for every channel.
    pub channel_ids: Vec<i64>,
    pub before_id: Option<i64>,
    pub after_id: Option<i64>,
    pub limit: u32,
}

/// A channel search: whose messages, and the ID bounds.
pub struct ChannelSearch {
    pub guild_id: i64,
    pub channel_id: i64,
    /// Whose messages are searched, or everyone's.
    pub author_id: Option<i64>,
    /// The first message, included, or none for the newest ones.
    pub from_id: Option<i64>,
    /// The message to stop before.
    pub before_id: i64,
    pub limit: u32,
}

/// One shard's open file.
pub struct ShardDatabase {
    connection: Connection,

    /// Guilds whose storage is full. Their new messages aren't stored until space is freed.
    full_guilds: HashSet<i64>,

    /// Guilds that received new messages since the bot last asked.
    active_guilds: HashSet<i64>,
}

impl ShardDatabase {
    /// Opens or creates a shard file and applies the schema changes it's missing.
    ///
    /// # Errors
    ///
    /// Returns an error when the file can't be opened, or was written by a newer schema version.
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut connection = Connection::open(path).map_err(to_error)?;

        // WAL lets lookups read while a write is in progress, and NORMAL syncing is safe with WAL.
        // A crash can lose the last few writes, which a cache can afford.
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .map_err(to_error)?;
        connection
            .pragma_update(None, "synchronous", "NORMAL")
            .map_err(to_error)?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(to_error)?;

        migrate(&mut connection, path)?;

        connection
            .execute_batch(
                "CREATE TEMP TABLE IF NOT EXISTS kept_guilds (guild_id INTEGER PRIMARY KEY)",
            )
            .map_err(to_error)?;

        let full_guilds = {
            let mut statement = connection
                .prepare(
                    "SELECT guild_id FROM guild_storage_events WHERE full_since IS NOT NULL AND full_until IS NULL",
                )
                .map_err(to_error)?;

            statement
                .query_map([], |row| row.get(0))
                .map_err(to_error)?
                .collect::<Result<HashSet<i64>, _>>()
                .map_err(to_error)?
        };

        Ok(Self {
            connection,
            full_guilds,
            active_guilds: HashSet::new(),
        })
    }

    /// Gets the last stream entry this file covers.
    pub fn cursor(&self) -> Result<Option<StreamId>, String> {
        let value: Option<String> = self
            .connection
            .query_row(
                "SELECT stream_id FROM stream_cursor WHERE id = 0",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(to_error)?;

        Ok(value.as_deref().and_then(StreamId::parse))
    }

    /// Applies one batch of stream entries and moves the cursor past them, in one transaction.
    ///
    /// # Returns
    ///
    /// How many messages were new.
    pub fn apply_batch(
        &mut self,
        events: &[GatewayEvent],
        cursor: StreamId,
    ) -> Result<usize, String> {
        let transaction = self.connection.transaction().map_err(to_error)?;
        let mut inserted = 0;
        let mut active = Vec::new();

        for event in events {
            match event {
                GatewayEvent::Created(message) => {
                    if self.full_guilds.contains(&message.guild_id) {
                        continue;
                    }

                    if insert_message(&transaction, message)? {
                        inserted += 1;
                        active.push(message.guild_id);
                    }
                }
                GatewayEvent::Deleted {
                    guild_id,
                    message_ids,
                } => {
                    for message_id in message_ids {
                        mark_deleted(&transaction, *guild_id, *message_id)?;
                    }
                }
            }
        }

        transaction
            .execute(
                "INSERT INTO stream_cursor (id, stream_id) VALUES (0, ?1)
                 ON CONFLICT (id) DO UPDATE SET stream_id = excluded.stream_id",
                params![cursor.to_string()],
            )
            .map_err(to_error)?;
        transaction.commit().map_err(to_error)?;

        self.active_guilds.extend(active);
        Ok(inserted)
    }

    /// Inserts messages the bot sent, skipping ones already stored and ones in full guilds.
    ///
    /// # Returns
    ///
    /// How many were new.
    pub fn insert(&mut self, messages: &[NewMessage]) -> Result<usize, String> {
        let transaction = self.connection.transaction().map_err(to_error)?;
        let mut inserted = 0;
        let mut active = Vec::new();

        for message in messages {
            if self.full_guilds.contains(&message.guild_id) {
                continue;
            }

            if insert_message(&transaction, message)? {
                inserted += 1;
                active.push(message.guild_id);
            }
        }

        transaction.commit().map_err(to_error)?;

        self.active_guilds.extend(active);
        Ok(inserted)
    }

    /// Gets the stored messages among the IDs that belong to the guild.
    pub fn get(&self, guild_id: i64, message_ids: &[i64]) -> Result<Vec<StoredMessage>, String> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT * FROM messages WHERE id = ?1 AND guild_id = ?2")
            .map_err(to_error)?;
        let mut messages = Vec::with_capacity(message_ids.len());

        for message_id in message_ids {
            if let Some(message) = statement
                .query_row(params![message_id, guild_id], to_message)
                .optional()
                .map_err(to_error)?
            {
                messages.push(message);
            }
        }

        Ok(messages)
    }

    /// Gets an author's newest messages in a channel that aren't deleted, newest first.
    pub fn recent_by_author(
        &self,
        guild_id: i64,
        channel_id: i64,
        author_id: i64,
        limit: u32,
    ) -> Result<Vec<StoredMessage>, String> {
        let mut statement = self
            .connection
            .prepare_cached(
                "SELECT * FROM messages
                 WHERE channel_id = ?1 AND author_id = ?2 AND guild_id = ?3 AND deleted = 0
                 ORDER BY created_at DESC
                 LIMIT ?4",
            )
            .map_err(to_error)?;

        statement
            .query_map(params![channel_id, author_id, guild_id, limit], to_message)
            .map_err(to_error)?
            .collect::<Result<_, _>>()
            .map_err(to_error)
    }

    /// Gets the authors' messages between two IDs, newest first, including deleted ones.
    ///
    /// Each author is read on their own, newest first through the `(author_id, id)` index, and
    /// the results are merged. One query over every author would have to sort all their messages
    /// in the range for every page.
    pub fn search_by_author(&self, search: &AuthorSearch) -> Result<Vec<StoredMessage>, String> {
        let channel_filter = if search.channel_ids.is_empty() {
            String::new()
        } else {
            let placeholders = vec!["?"; search.channel_ids.len()].join(", ");
            format!(" AND channel_id IN ({placeholders})")
        };
        let sql = format!(
            "SELECT * FROM messages
             WHERE author_id = ? AND id < ? AND id > ? AND guild_id = ?{channel_filter}
             ORDER BY id DESC
             LIMIT ?"
        );
        let mut statement = self.connection.prepare_cached(&sql).map_err(to_error)?;
        let mut messages = Vec::new();

        for author_id in &search.author_ids {
            let mut values: Vec<i64> = vec![
                *author_id,
                search.before_id.unwrap_or(i64::MAX),
                search.after_id.unwrap_or(0),
                search.guild_id,
            ];
            values.extend(&search.channel_ids);
            values.push(i64::from(search.limit));

            let rows = statement
                .query_map(rusqlite::params_from_iter(values), to_message)
                .map_err(to_error)?;

            for row in rows {
                messages.push(row.map_err(to_error)?);
            }
        }

        // Every ID is a number below 2^63, so comparing them as numbers keeps snowflake order.
        messages.sort_unstable_by_key(|message| {
            std::cmp::Reverse(message.id.parse::<i64>().unwrap_or_default())
        });
        messages.truncate(search.limit as usize);

        Ok(messages)
    }

    /// Gets a channel's messages that aren't deleted: from one on, oldest first, or the newest ones,
    /// newest first.
    pub fn search_channel(&self, search: &ChannelSearch) -> Result<Vec<StoredMessage>, String> {
        let author_filter = if search.author_id.is_some() {
            " AND author_id = ?6"
        } else {
            ""
        };
        let order = if search.from_id.is_some() {
            "ASC"
        } else {
            "DESC"
        };
        let sql = format!(
            "SELECT * FROM messages
             WHERE channel_id = ?1 AND id >= ?2 AND id < ?3 AND guild_id = ?4 AND deleted = 0{author_filter}
             ORDER BY id {order}
             LIMIT ?5"
        );
        let mut values = vec![
            search.channel_id,
            search.from_id.unwrap_or(0),
            search.before_id,
            search.guild_id,
            i64::from(search.limit),
        ];
        values.extend(search.author_id);

        self.connection
            .prepare_cached(&sql)
            .map_err(to_error)?
            .query_map(rusqlite::params_from_iter(values), to_message)
            .map_err(to_error)?
            .collect::<Result<_, _>>()
            .map_err(to_error)
    }

    /// Replaces a message's content.
    ///
    /// # Returns
    ///
    /// Whether the message was stored.
    pub fn update_content(
        &self,
        guild_id: i64,
        message_id: i64,
        content: &str,
    ) -> Result<bool, String> {
        let changed = self
            .connection
            .prepare_cached("UPDATE messages SET content = ?1 WHERE id = ?2 AND guild_id = ?3")
            .map_err(to_error)?
            .execute(params![content, message_id, guild_id])
            .map_err(to_error)?;

        Ok(changed > 0)
    }

    /// Marks messages as deleted.
    ///
    /// # Returns
    ///
    /// The IDs that weren't stored.
    pub fn mark_deleted(&mut self, guild_id: i64, message_ids: &[i64]) -> Result<Vec<i64>, String> {
        let transaction = self.connection.transaction().map_err(to_error)?;
        let mut missing = Vec::new();

        for message_id in message_ids {
            if !mark_deleted(&transaction, guild_id, *message_id)? {
                missing.push(*message_id);
            }
        }

        transaction.commit().map_err(to_error)?;
        Ok(missing)
    }

    /// Removes one chunk of messages created at or before a time, outside the kept guilds.
    ///
    /// # Returns
    ///
    /// How many were removed; fewer than a full chunk means none are left.
    pub fn delete_expired_chunk(
        &mut self,
        created_before: i64,
        kept_guild_ids: &[i64],
    ) -> Result<usize, String> {
        if kept_guild_ids.is_empty() {
            return self
                .connection
                .prepare_cached(
                    "DELETE FROM messages
                     WHERE id IN (SELECT id FROM messages WHERE created_at <= ?1 LIMIT ?2)",
                )
                .map_err(to_error)?
                .execute(params![created_before, EXPIRY_CHUNK_SIZE as i64])
                .map_err(to_error);
        }

        let transaction = self.connection.transaction().map_err(to_error)?;

        transaction
            .execute("DELETE FROM temp.kept_guilds", [])
            .map_err(to_error)?;

        {
            let mut insert = transaction
                .prepare_cached("INSERT OR IGNORE INTO temp.kept_guilds (guild_id) VALUES (?1)")
                .map_err(to_error)?;

            for guild_id in kept_guild_ids {
                insert.execute(params![guild_id]).map_err(to_error)?;
            }
        }

        let removed = transaction
            .prepare_cached(
                "DELETE FROM messages
                 WHERE id IN (
                    SELECT id FROM messages
                    WHERE created_at <= ?1 AND guild_id NOT IN (SELECT guild_id FROM temp.kept_guilds)
                    LIMIT ?2
                 )",
            )
            .map_err(to_error)?
            .execute(params![created_before, EXPIRY_CHUNK_SIZE as i64])
            .map_err(to_error)?;

        transaction.commit().map_err(to_error)?;
        Ok(removed)
    }

    /// Gets a guild's usage, oldest message, and storage events.
    pub fn usage(&self, guild_id: i64) -> Result<Usage, String> {
        self.connection
            .prepare_cached(
                "SELECT
                    coalesce((SELECT bytes FROM guild_usage WHERE guild_id = ?1), 0) AS bytes,
                    (SELECT min(created_at) FROM messages WHERE guild_id = ?1) AS oldest_created_at,
                    events.cleanup_cutoff,
                    events.full_since,
                    events.full_until
                 FROM (SELECT ?1 AS guild_id) AS requested
                 LEFT JOIN guild_storage_events AS events ON events.guild_id = requested.guild_id",
            )
            .map_err(to_error)?
            .query_row(params![guild_id], |row| {
                Ok(Usage {
                    bytes: row.get(0)?,
                    oldest_created_at: row.get(1)?,
                    cleanup_cutoff: row.get(2)?,
                    full_since: row.get(3)?,
                    full_until: row.get(4)?,
                })
            })
            .map_err(to_error)
    }

    /// Removes one chunk of a guild's oldest messages created at or before a time, and remembers
    /// the newest one removed so logs can say a missing message was removed by cleanup.
    ///
    /// # Returns
    ///
    /// How many were removed.
    pub fn delete_oldest_chunk(
        &mut self,
        guild_id: i64,
        created_before: i64,
    ) -> Result<usize, String> {
        let transaction = self.connection.transaction().map_err(to_error)?;

        let removed: Vec<i64> = transaction
            .prepare_cached(
                "DELETE FROM messages
                 WHERE id IN (
                    SELECT id FROM messages
                    WHERE guild_id = ?1 AND created_at <= ?2
                    ORDER BY created_at
                    LIMIT ?3
                 )
                 RETURNING created_at",
            )
            .map_err(to_error)?
            .query_map(
                params![guild_id, created_before, CLEANUP_CHUNK_SIZE as i64],
                |row| row.get(0),
            )
            .map_err(to_error)?
            .collect::<Result<_, _>>()
            .map_err(to_error)?;

        if let Some(newest) = removed.iter().max() {
            transaction
                .execute(
                    "INSERT INTO guild_storage_events (guild_id, cleanup_cutoff) VALUES (?1, ?2)
                     ON CONFLICT (guild_id) DO UPDATE SET
                        cleanup_cutoff = max(coalesce(cleanup_cutoff, 0), excluded.cleanup_cutoff)",
                    params![guild_id, newest],
                )
                .map_err(to_error)?;
        }

        transaction.commit().map_err(to_error)?;
        Ok(removed.len())
    }

    /// Records that a guild's storage filled up or stopped being full.
    pub fn set_full(&mut self, guild_id: i64, is_full: bool, at: i64) -> Result<(), String> {
        if is_full {
            self.connection
                .execute(
                    "INSERT INTO guild_storage_events (guild_id, full_since) VALUES (?1, ?2)
                     ON CONFLICT (guild_id) DO UPDATE SET full_since = excluded.full_since, full_until = NULL",
                    params![guild_id, at],
                )
                .map_err(to_error)?;
            self.full_guilds.insert(guild_id);
        } else {
            self.connection
                .execute(
                    "UPDATE guild_storage_events SET full_until = ?1 WHERE guild_id = ?2",
                    params![at, guild_id],
                )
                .map_err(to_error)?;
            self.full_guilds.remove(&guild_id);
        }

        Ok(())
    }

    /// Takes the guilds that received new messages since the last call, plus the full ones, whose
    /// storage the bot checks again until it frees up.
    pub fn take_active_guilds(&mut self) -> Vec<i64> {
        let mut guilds: HashSet<i64> = self.active_guilds.drain().collect();

        guilds.extend(&self.full_guilds);
        guilds.into_iter().collect()
    }
}

/// Inserts a message unless it's already stored.
///
/// # Returns
///
/// Whether it was new.
fn insert_message(connection: &Connection, message: &NewMessage) -> Result<bool, String> {
    let inserted = connection
        .prepare_cached(
            "INSERT INTO messages (
                id, guild_id, author_id, channel_id, sticker_id, created_at, reference_id,
                attachment_urls, embeds, components, content, deleted, format, author_bot
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT (id) DO NOTHING",
        )
        .map_err(to_error)?
        .execute(params![
            message.id,
            message.guild_id,
            message.author_id,
            message.channel_id,
            message.sticker_id,
            message.created_at,
            message.reference_id,
            message.attachment_urls,
            message.embeds,
            message.components,
            message.content,
            message.deleted,
            message.format,
            message.author_bot
        ])
        .map_err(to_error)?;

    Ok(inserted > 0)
}

/// Marks one message as deleted.
///
/// # Returns
///
/// Whether it was stored.
fn mark_deleted(connection: &Connection, guild_id: i64, message_id: i64) -> Result<bool, String> {
    let changed = connection
        .prepare_cached("UPDATE messages SET deleted = 1 WHERE id = ?1 AND guild_id = ?2")
        .map_err(to_error)?
        .execute(params![message_id, guild_id])
        .map_err(to_error)?;

    Ok(changed > 0)
}

/// Applies the schema changes the file is missing, and refuses files from a newer build.
fn migrate(connection: &mut Connection, path: &Path) -> Result<(), String> {
    let migrations = migrations();
    let latest = migrations.len() as i64;
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(to_error)?;

    if version > latest {
        return Err(format!(
            "This message store file uses schema version {version}, but this build only knows up to {latest}."
        ));
    }

    if version == latest {
        return Ok(());
    }

    let transaction = connection.transaction().map_err(to_error)?;

    for migration in &migrations[version as usize..] {
        transaction.execute_batch(migration).map_err(to_error)?;
    }

    transaction
        .pragma_update(None, "user_version", latest)
        .map_err(to_error)?;
    transaction.commit().map_err(to_error)?;

    if version == 0 {
        info!("Created {}.", path.display());
    } else {
        info!(
            "Upgraded {} from schema version {version} to {latest}.",
            path.display()
        );
    }

    Ok(())
}

/// Converts a row into the message the bot receives.
fn to_message(row: &Row<'_>) -> rusqlite::Result<StoredMessage> {
    Ok(StoredMessage {
        id: row.get::<_, i64>("id")?.to_string(),
        guild_id: row.get::<_, i64>("guild_id")?.to_string(),
        author_id: row.get::<_, i64>("author_id")?.to_string(),
        channel_id: row.get::<_, i64>("channel_id")?.to_string(),
        sticker_id: row
            .get::<_, Option<i64>>("sticker_id")?
            .map(|id| id.to_string()),
        created_at: row.get("created_at")?,
        reference_id: row
            .get::<_, Option<i64>>("reference_id")?
            .map(|id| id.to_string()),
        attachment_urls: row.get("attachment_urls")?,
        embeds: row.get("embeds")?,
        components: row.get("components")?,
        content: row.get("content")?,
        deleted: row.get::<_, i64>("deleted")? != 0,
        format: row.get("format")?,
        author_bot: row.get::<_, i64>("author_bot")? != 0,
    })
}

/// Converts a SQLite error into the message sent to the bot.
fn to_error(error: rusqlite::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: i64, guild_id: i64) -> NewMessage {
        NewMessage {
            id,
            guild_id,
            author_id: 7,
            channel_id: 8,
            sticker_id: None,
            created_at: id,
            reference_id: None,
            attachment_urls: "[]".to_owned(),
            embeds: "[]".to_owned(),
            components: "[]".to_owned(),
            content: Some("hello".to_owned()),
            deleted: false,
            format: 1,
            author_bot: false,
        }
    }

    fn open() -> (tempfile::TempDir, ShardDatabase) {
        let directory = tempfile::tempdir().unwrap();
        let database = ShardDatabase::open(&directory.path().join("0.db")).unwrap();

        (directory, database)
    }

    #[test]
    fn saves_the_cursor_with_the_batch() {
        let (_directory, mut database) = open();
        let cursor = StreamId {
            milliseconds: 5,
            sequence: 1,
        };

        assert_eq!(database.cursor().unwrap(), None);

        let inserted = database
            .apply_batch(&[GatewayEvent::Created(message(10, 1))], cursor)
            .unwrap();

        assert_eq!(inserted, 1);
        assert_eq!(database.cursor().unwrap(), Some(cursor));
        assert_eq!(database.get(1, &[10]).unwrap()[0].format, 1);
    }

    #[test]
    fn replaying_a_batch_stores_nothing_twice() {
        let (_directory, mut database) = open();
        let events = [GatewayEvent::Created(message(10, 1))];

        database.apply_batch(&events, StreamId::default()).unwrap();
        let inserted = database.apply_batch(&events, StreamId::default()).unwrap();

        assert_eq!(inserted, 0);
        // Three empty JSON arrays and five characters of content.
        assert_eq!(
            database.usage(1).unwrap().bytes,
            i64::from(ROW_OVERHEAD_BYTES) + 6 + 5
        );
    }

    #[test]
    fn applies_deletions_from_the_stream() {
        let (_directory, mut database) = open();

        database
            .apply_batch(
                &[
                    GatewayEvent::Created(message(10, 1)),
                    GatewayEvent::Deleted {
                        guild_id: 1,
                        message_ids: vec![10],
                    },
                ],
                StreamId::default(),
            )
            .unwrap();

        assert!(database.get(1, &[10]).unwrap()[0].deleted);
        assert!(database.recent_by_author(1, 8, 7, 10).unwrap().is_empty());
    }

    #[test]
    fn keeps_lookups_inside_their_guild() {
        let (_directory, mut database) = open();

        database.insert(&[message(10, 1)]).unwrap();

        assert!(database.get(2, &[10]).unwrap().is_empty());
        assert_eq!(database.mark_deleted(2, &[10]).unwrap(), vec![10]);
        assert!(!database.update_content(2, 10, "edited").unwrap());
    }

    #[test]
    fn skips_full_guilds_until_they_free_up() {
        let (_directory, mut database) = open();

        database.set_full(1, true, 100).unwrap();
        assert_eq!(database.insert(&[message(10, 1)]).unwrap(), 0);

        database.set_full(1, false, 200).unwrap();
        assert_eq!(database.insert(&[message(10, 1)]).unwrap(), 1);

        let usage = database.usage(1).unwrap();
        assert_eq!((usage.full_since, usage.full_until), (Some(100), Some(200)));
    }

    #[test]
    fn remembers_full_guilds_across_restarts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("0.db");

        ShardDatabase::open(&path)
            .unwrap()
            .set_full(1, true, 100)
            .unwrap();

        let mut reopened = ShardDatabase::open(&path).unwrap();
        assert_eq!(reopened.insert(&[message(10, 1)]).unwrap(), 0);
        assert_eq!(reopened.take_active_guilds(), vec![1]);
    }

    #[test]
    fn takes_active_guilds_once() {
        let (_directory, mut database) = open();

        database.insert(&[message(10, 1), message(11, 2)]).unwrap();

        let mut guilds = database.take_active_guilds();
        guilds.sort_unstable();

        assert_eq!(guilds, vec![1, 2]);
        assert!(database.take_active_guilds().is_empty());
    }

    #[test]
    fn searches_an_author_between_ids() {
        let (_directory, mut database) = open();

        database
            .insert(&[
                message(10, 1),
                message(11, 1),
                message(12, 1),
                message(13, 1),
            ])
            .unwrap();

        let search = AuthorSearch {
            guild_id: 1,
            author_ids: vec![7],
            channel_ids: vec![8],
            before_id: Some(13),
            after_id: Some(10),
            limit: 10,
        };
        let ids: Vec<String> = database
            .search_by_author(&search)
            .unwrap()
            .into_iter()
            .map(|message| message.id)
            .collect();

        assert_eq!(ids, vec!["12", "11"]);
    }

    fn sent(id: i64, author_id: i64, channel_id: i64) -> NewMessage {
        NewMessage {
            author_id,
            channel_id,
            ..message(id, 1)
        }
    }

    #[test]
    fn searches_several_authors_and_channels_newest_first() {
        let (_directory, mut database) = open();

        database
            .insert(&[
                sent(10, 7, 8),
                sent(11, 9, 8),
                sent(12, 7, 20),
                sent(13, 9, 21),
                sent(14, 5, 8),
                sent(15, 7, 21),
            ])
            .unwrap();

        let search = |author_ids: Vec<i64>, channel_ids: Vec<i64>, limit: u32| {
            database
                .search_by_author(&AuthorSearch {
                    guild_id: 1,
                    author_ids,
                    channel_ids,
                    before_id: None,
                    after_id: None,
                    limit,
                })
                .unwrap()
                .into_iter()
                .map(|message| message.id)
                .collect::<Vec<_>>()
        };

        // Authors 7 and 9 across every channel, interleaved by ID.
        assert_eq!(
            search(vec![7, 9], vec![], 10),
            vec!["15", "13", "12", "11", "10"]
        );
        // The same authors, only in channels 8 and 21.
        assert_eq!(
            search(vec![7, 9], vec![8, 21], 10),
            vec!["15", "13", "11", "10"]
        );
        // The limit applies to the merged page, not to each author.
        assert_eq!(search(vec![7, 9], vec![], 2), vec!["15", "13"]);
    }

    #[test]
    fn expires_outside_kept_guilds() {
        let (_directory, mut database) = open();

        database
            .insert(&[message(10, 1), message(11, 2), message(500, 1)])
            .unwrap();

        assert_eq!(database.delete_expired_chunk(100, &[2]).unwrap(), 1);
        assert!(database.get(1, &[10]).unwrap().is_empty());
        assert_eq!(database.get(2, &[11]).unwrap().len(), 1);
        assert_eq!(database.delete_expired_chunk(100, &[]).unwrap(), 1);
        assert_eq!(database.get(1, &[500]).unwrap().len(), 1);
    }

    #[test]
    fn cleanup_records_the_newest_message_removed() {
        let (_directory, mut database) = open();

        database
            .insert(&[message(10, 1), message(20, 1), message(30, 1)])
            .unwrap();

        assert_eq!(database.delete_oldest_chunk(1, 20).unwrap(), 2);

        let usage = database.usage(1).unwrap();
        assert_eq!(usage.cleanup_cutoff, Some(20));
        assert_eq!(usage.oldest_created_at, Some(30));
    }

    #[test]
    fn updates_usage_when_content_changes() {
        let (_directory, mut database) = open();

        database.insert(&[message(10, 1)]).unwrap();
        let before = database.usage(1).unwrap().bytes;

        assert!(database.update_content(1, 10, "hello there").unwrap());
        assert_eq!(database.usage(1).unwrap().bytes, before + 6);
    }

    #[test]
    fn upgrades_a_file_the_bot_wrote() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("0.db");

        {
            let connection = Connection::open(&path).unwrap();

            for migration in &migrations()[..3] {
                connection.execute_batch(migration).unwrap();
            }
            connection.pragma_update(None, "user_version", 3).unwrap();
            connection
                .execute(
                    "INSERT INTO messages (id, guild_id, author_id, channel_id, created_at, attachment_urls, embeds, components, content)
                     VALUES (10, 1, 7, 8, 10, '[]', '[{\"title\":\"t\"}]', '[]', 'old')",
                    [],
                )
                .unwrap();
        }

        let database = ShardDatabase::open(&path).unwrap();
        let [stored] = database.get(1, &[10]).unwrap().try_into().unwrap();

        assert_eq!(stored.format, 0);
        assert_eq!(stored.embeds, r#"[{"title":"t"}]"#);
        assert_eq!(stored.content.as_deref(), Some("old"));
        assert_eq!(
            database.usage(1).unwrap().bytes,
            i64::from(ROW_OVERHEAD_BYTES) + 2 + 15 + 2 + 3
        );
    }

    #[test]
    fn refuses_a_newer_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("0.db");

        Connection::open(&path)
            .unwrap()
            .pragma_update(None, "user_version", 99)
            .unwrap();

        assert!(ShardDatabase::open(&path).is_err());
    }
}
