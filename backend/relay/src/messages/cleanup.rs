//! Removes messages: ones past their server's age limit, and a server's oldest ones when its
//! storage fills up. The core decides when, since the rules are in its database.
//!
//! It has a connection of its own, so removing many messages never holds up saving or lookups.

use diesel::{
    QueryableByName,
    pg::Pg,
    query_builder::{BoxedSqlQuery, SqlQuery},
    sql_types,
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl, SimpleAsyncConnection};
use serde::Serialize;
use tokio::sync::Mutex;

use crate::messages::{
    database::{Database, DatabaseError, list_days, start_of},
    events::{created_at, first_id_at},
    store::add_usage,
};

/// The most messages one statement removes, so others never wait long for it.
const CHUNK_SIZE: i64 = 2_000;

/// The same for a storage cleanup, which looks at what's left after each.
const STORAGE_CHUNK_SIZE: i64 = 500;

/// Messages sent up to a time that are removed, except in some servers.
pub struct Expiry {
    pub created_before: i64,
    pub except_guild_ids: Vec<i64>,
}

/// What a storage cleanup removed.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub deleted_count: usize,
    pub freed_bytes: i64,
    pub remaining_bytes: i64,
    pub is_target_reached: bool,
}

/// A message that was removed.
#[derive(QueryableByName)]
struct Removed {
    #[diesel(sql_type = sql_types::BigInt)]
    id: i64,
    #[diesel(sql_type = sql_types::BigInt)]
    guild_id: i64,
    #[diesel(sql_type = sql_types::Integer)]
    size: i32,
}

/// What a server's messages of one day take up.
#[derive(QueryableByName)]
struct DayUsage {
    #[diesel(sql_type = sql_types::BigInt)]
    guild_id: i64,
    #[diesel(sql_type = sql_types::BigInt)]
    count: i64,
    #[diesel(sql_type = sql_types::BigInt)]
    bytes: i64,
}

#[derive(QueryableByName)]
struct Bytes {
    #[diesel(sql_type = sql_types::BigInt)]
    bytes: i64,
}

/// Removes messages, one job at a time.
pub struct Cleanup {
    database: Mutex<Database>,
}

impl Cleanup {
    pub fn new(database: Database) -> Self {
        Self {
            database: Mutex::new(database),
        }
    }

    /// Removes expired messages.
    ///
    /// # Returns
    ///
    /// How many were removed.
    pub async fn delete_expired(&self, passes: &[Expiry]) -> Result<usize, DatabaseError> {
        let mut database = self.database.lock().await;
        let result = expire(&mut database, passes).await;

        if result.is_err() {
            database.disconnect();
        }
        result
    }

    /// Removes a server's oldest messages until it stores at most `target_bytes`: first ones sent
    /// up to `created_before`, then newer ones when that's allowed.
    pub async fn free_storage(
        &self,
        guild_id: i64,
        target_bytes: i64,
        created_before: Option<i64>,
        should_bypass_overflow: bool,
    ) -> Result<CleanupResult, DatabaseError> {
        let mut cutoffs = vec![created_before.map_or(i64::MAX, after)];
        if created_before.is_some() && should_bypass_overflow {
            cutoffs.push(i64::MAX);
        }

        let mut database = self.database.lock().await;
        let result = free(&mut database, guild_id, target_bytes, &cutoffs).await;

        if result.is_err() {
            database.disconnect();
        }
        result
    }
}

/// Gets the lowest ID of messages sent after a time, which itself still counts as before.
fn after(milliseconds: i64) -> i64 {
    first_id_at(milliseconds.saturating_add(1))
}

async fn expire(database: &mut Database, passes: &[Expiry]) -> Result<usize, DatabaseError> {
    let connection = database.connection().await?;
    let mut removed = 0;

    for pass in passes {
        if pass.except_guild_ids.is_empty() {
            for day in list_days(connection).await? {
                if start_of(day + 1) <= pass.created_before.saturating_add(1) {
                    removed += drop_day(connection, day).await?;
                }
            }
        }

        // Going on from the last one means the messages that stay are only looked at once.
        let mut last_id = 0;
        loop {
            let chunk = delete(
                connection,
                diesel::sql_query(
                    "DELETE FROM messages WHERE id = ANY (ARRAY(
                        SELECT id FROM messages
                        WHERE id > $1 AND id < $2 AND guild_id <> ALL ($3)
                        ORDER BY id LIMIT $4
                     )) RETURNING id, guild_id, size",
                )
                .into_boxed()
                .bind::<sql_types::BigInt, _>(last_id)
                .bind::<sql_types::BigInt, _>(after(pass.created_before))
                .bind::<sql_types::Array<sql_types::BigInt>, _>(&pass.except_guild_ids)
                .bind::<sql_types::BigInt, _>(CHUNK_SIZE),
            )
            .await?;

            removed += chunk.len();
            match chunk.iter().map(|message| message.id).max() {
                Some(id) => last_id = id,
                None => break,
            }
        }
    }
    Ok(removed)
}

/// Removes a whole day at once.
async fn drop_day(connection: &mut AsyncPgConnection, day: i64) -> diesel::QueryResult<usize> {
    let table = format!("messages_day_{day}");

    connection
        .transaction(async |connection| {
            // Nothing may be added between counting and dropping.
            connection
                .batch_execute(&format!("LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE"))
                .await?;
            let usage: Vec<DayUsage> = diesel::sql_query(format!(
                "SELECT guild_id, count(*) AS count, sum(size)::bigint AS bytes
                 FROM {table} GROUP BY guild_id"
            ))
            .load(connection)
            .await?;
            connection
                .batch_execute(&format!("DROP TABLE {table}"))
                .await?;
            add_usage(
                connection,
                usage.iter().map(|found| (found.guild_id, -found.bytes)),
            )
            .await?;
            Ok(usage.iter().map(|found| found.count as usize).sum())
        })
        .await
}

async fn free(
    database: &mut Database,
    guild_id: i64,
    target_bytes: i64,
    cutoffs: &[i64],
) -> Result<CleanupResult, DatabaseError> {
    let connection = database.connection().await?;
    let start_bytes = stored_bytes(connection, guild_id).await?;
    let (mut bytes, mut deleted_count) = (start_bytes, 0);

    for cutoff in cutoffs {
        while bytes > target_bytes {
            let removed = delete(
                connection,
                diesel::sql_query(
                    "DELETE FROM messages WHERE id = ANY (ARRAY(
                        SELECT id FROM messages WHERE guild_id = $1 AND id < $2
                        ORDER BY id LIMIT $3
                     )) RETURNING id, guild_id, size",
                )
                .into_boxed()
                .bind::<sql_types::BigInt, _>(guild_id)
                .bind::<sql_types::BigInt, _>(cutoff)
                .bind::<sql_types::BigInt, _>(STORAGE_CHUNK_SIZE),
            )
            .await?;
            let Some(newest) = removed.iter().map(|message| message.id).max() else {
                break;
            };

            // Lets logs say that a missing message was cleaned up.
            diesel::sql_query(
                "INSERT INTO guild_storage_events AS stored (guild_id, cleanup_cutoff)
                 VALUES ($1, $2) ON CONFLICT (guild_id) DO UPDATE SET
                 cleanup_cutoff = greatest(stored.cleanup_cutoff, excluded.cleanup_cutoff)",
            )
            .bind::<sql_types::BigInt, _>(guild_id)
            .bind::<sql_types::BigInt, _>(created_at(newest))
            .execute(connection)
            .await?;
            deleted_count += removed.len();
            bytes = stored_bytes(connection, guild_id).await?;
        }
    }

    Ok(CleanupResult {
        deleted_count,
        freed_bytes: (start_bytes - bytes).max(0),
        remaining_bytes: bytes,
        is_target_reached: bytes <= target_bytes,
    })
}

/// Runs a statement that removes messages, and takes them off their servers' usage.
async fn delete(
    connection: &mut AsyncPgConnection,
    statement: BoxedSqlQuery<'_, Pg, SqlQuery>,
) -> diesel::QueryResult<Vec<Removed>> {
    connection
        .transaction(async |connection| {
            let removed: Vec<Removed> = statement.load(connection).await?;
            let sizes = removed
                .iter()
                .map(|message| (message.guild_id, -i64::from(message.size)));
            add_usage(connection, sizes).await?;
            Ok(removed)
        })
        .await
}

async fn stored_bytes(
    connection: &mut AsyncPgConnection,
    guild_id: i64,
) -> diesel::QueryResult<i64> {
    let found: Vec<Bytes> = diesel::sql_query("SELECT bytes FROM guild_usage WHERE guild_id = $1")
        .bind::<sql_types::BigInt, _>(guild_id)
        .load(connection)
        .await?;
    Ok(found.first().map_or(0, |found| found.bytes))
}
