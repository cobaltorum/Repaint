//! One shard's SQLite file.
//!
//! The tables are the TypeScript version's, so its files are used as they are, and it can still
//! open ones written here.

use std::{
    collections::HashSet,
    path::Path,
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use repaint_service::{
    info,
    log::{LINES_PER_INTERVAL, count, duration, plural},
    protocol::messages::{StoredMessage, Usage},
    stream::StreamId,
};
use rusqlite::{Connection, OptionalExtension, Row, params};

use super::{MessageEvent, NewMessage, created_at};

/// The most rows one expiry statement removes, so lookups can run between chunks.
pub const EXPIRY_CHUNK_SIZE: usize = 500;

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
pub struct Store {
    connection: Connection,

    /// Guilds whose storage is full. Their new messages aren't stored until space is freed.
    full_guilds: HashSet<i64>,

    /// Guilds that received new messages since the core last asked.
    active_guilds: HashSet<i64>,
}

impl Store {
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

        // Counting each server's usage in a trigger makes SQLite copy every page it changes to a
        // temporary file first, which took longer than saving the messages.
        for (setting, value) in [
            ("temp_store", 2),              // in memory
            ("cache_size", -64 * 1024),     // KiB
            ("wal_autocheckpoint", 16_000), // pages of 4 KiB
        ] {
            connection
                .pragma_update(None, setting, value)
                .map_err(to_error)?;
        }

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
        events: &[MessageEvent],
        cursor: StreamId,
    ) -> Result<usize, String> {
        let transaction = self.connection.transaction().map_err(to_error)?;
        let mut inserted = 0;
        let mut active = Vec::new();

        for event in events {
            match event {
                MessageEvent::Created(message) => {
                    if self.full_guilds.contains(&message.guild_id) {
                        continue;
                    }

                    if insert_message(&transaction, message)? {
                        inserted += 1;
                        active.push(message.guild_id);
                    }
                }
                MessageEvent::Deleted {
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

    /// Inserts messages the core sent, skipping ones already stored and ones in full guilds.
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
    /// storage the core checks again until it frees up.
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
            created_at(message.id),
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
            "This message file uses schema version {version}, but this build only knows up to {latest}."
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

/// Converts a row into the message the core receives.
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

/// Converts a SQLite error into the message sent to the core.
fn to_error(error: rusqlite::Error) -> String {
    error.to_string()
}

/// Gets the shard a server belongs to, by Discord's own formula.
pub fn shard_of(guild_id: i64, shard_count: u32) -> u32 {
    ((guild_id as u64 >> 22) % u64::from(shard_count)) as u32
}

// What the messages half did lately, for a line in the log now and then.

/// Counters for the periodic summary, reset each time it's written.
#[derive(Default)]
pub struct Stats {
    /// Messages from Discord that were new.
    pub discord_messages: AtomicU64,
    /// Messages the core fetched itself that were new.
    pub core_messages: AtomicU64,
    /// Messages Discord said were deleted.
    pub deletions: AtomicU64,
    /// Stream entries that couldn't be parsed.
    pub invalid_entries: AtomicU64,

    /// Requests the core sent.
    pub requests: AtomicU64,
    /// Requests that took longer than [`SLOW_REQUEST`].
    pub slow_requests: AtomicU64,
    /// Requests refused because a shard's queue was full.
    pub rejected_requests: AtomicU64,
    /// Requests that failed, including invalid ones.
    pub failed_requests: AtomicU64,
    /// The slowest request since the last summary.
    pub slowest: Mutex<Option<(Duration, &'static str)>>,

    /// Requests that waited for a shard to catch up.
    pub waits: AtomicU64,
    /// Requests answered before their shard had caught up.
    pub timeouts: AtomicU64,

    /// Connections from the core open now. Not reset by summaries.
    pub connections: AtomicU64,
}

/// A request slower than this is logged.
pub const SLOW_REQUEST: Duration = Duration::from_secs(1);

impl Stats {
    pub fn add(counter: &AtomicU64, amount: u64) -> u64 {
        counter.fetch_add(amount, Ordering::Relaxed)
    }

    /// Records a finished request.
    ///
    /// # Returns
    ///
    /// Whether it was slow and should be logged on its own.
    pub fn record_request(&self, operation: &'static str, took: Duration) -> bool {
        Self::add(&self.requests, 1);

        let mut slowest = self.slowest.lock().unwrap_or_else(PoisonError::into_inner);
        if slowest.is_none_or(|(slowest, _)| took > slowest) {
            *slowest = Some((took, operation));
        }
        drop(slowest);

        took >= SLOW_REQUEST && Self::add(&self.slow_requests, 1) < LINES_PER_INTERVAL
    }

    /// Takes the counters since the last summary and resets them.
    pub fn take(&self) -> Summary {
        let take = |counter: &AtomicU64| counter.swap(0, Ordering::Relaxed);

        Summary {
            discord_messages: take(&self.discord_messages),
            core_messages: take(&self.core_messages),
            deletions: take(&self.deletions),
            invalid_entries: take(&self.invalid_entries),
            requests: take(&self.requests),
            slow_requests: take(&self.slow_requests),
            rejected_requests: take(&self.rejected_requests),
            failed_requests: take(&self.failed_requests),
            slowest: self
                .slowest
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take(),
            waits: take(&self.waits),
            timeouts: take(&self.timeouts),
            connections: self.connections.load(Ordering::Relaxed),
        }
    }
}

/// The counters for one summary.
pub struct Summary {
    pub discord_messages: u64,
    pub core_messages: u64,
    pub deletions: u64,
    pub invalid_entries: u64,
    pub requests: u64,
    pub slow_requests: u64,
    pub rejected_requests: u64,
    pub failed_requests: u64,
    pub slowest: Option<(Duration, &'static str)>,
    pub waits: u64,
    pub timeouts: u64,
    pub connections: u64,
}

impl Summary {
    /// Describes what happened since the last summary in one line, mentioning problems only when
    /// there were some.
    pub fn describe(&self, interval: Duration) -> String {
        let mut parts = vec![format!(
            "Last {}: stored {} from Discord and {} from the core, applied {}",
            duration(interval),
            plural(self.discord_messages, "message", "messages"),
            count(self.core_messages),
            plural(self.deletions, "deletion", "deletions")
        )];

        let mut requests = format!("served {}", plural(self.requests, "request", "requests"));
        if let Some((slowest, operation)) = self.slowest {
            requests.push_str(&format!(" (slowest {} for {operation})", duration(slowest)));
        }

        parts.push(requests);

        if self.waits > 0 {
            parts.push(format!(
                "{} for a shard to catch up, {} gave up",
                plural(self.waits, "request waited", "requests waited"),
                count(self.timeouts)
            ));
        }

        for (amount, singular, plural_form) in [
            (self.slow_requests, "slow request", "slow requests"),
            (
                self.rejected_requests,
                "request rejected because a queue was full",
                "requests rejected because a queue was full",
            ),
            (self.failed_requests, "failed request", "failed requests"),
            (
                self.invalid_entries,
                "invalid stream entry skipped",
                "invalid stream entries skipped",
            ),
        ] {
            if amount > 0 {
                parts.push(plural(amount, singular, plural_form));
            }
        }

        parts.push(if self.connections == 0 {
            "the core isn't connected".to_owned()
        } else {
            plural(self.connections, "connection", "connections")
        });

        parts.join("; ") + "."
    }

    /// Whether anything in the summary needs attention.
    pub fn has_problems(&self) -> bool {
        self.slow_requests > 0
            || self.rejected_requests > 0
            || self.failed_requests > 0
            || self.invalid_entries > 0
            || self.timeouts > 0
            || self.connections == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrades_a_file_an_older_version_wrote() {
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

        let database = Store::open(&path).unwrap();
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

        assert!(Store::open(&path).is_err());
    }
}
