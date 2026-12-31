//! Record IDs, which count up from 1 in each server.

use diesel::{ExpressionMethods, upsert::excluded};
use diesel_async::{AsyncPgConnection, RunQueryDsl};

use crate::tables::id_counter;

/// The tables whose IDs count up from 1 in each server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CountedTable {
    AuditEntry,
    BanRequest,
    CustomCommandRun,
    DetectionAccountLink,
    DetectionAction,
    DetectionCase,
    DetectionCaseEvent,
    DetectionGap,
    DetectionName,
    DetectionSignal,
    DetectionSkip,
    Infraction,
    InfractionEvidence,
    InfractionRemovalJob,
    MessageReport,
    ModeratorNote,
    TierGrant,
}

/// Gives out the next IDs for a table in a server.
///
/// Inside a transaction, the server's counter for that table stays locked until it ends, so IDs
/// are given out in the order rows are written, and a transaction that's undone takes its count
/// back with it. Outside one, an ID whose row is never written is skipped.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn next_ids(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    table: CountedTable,
    count: i32,
) -> diesel::QueryResult<std::ops::RangeInclusive<i32>> {
    if count <= 0 {
        // This is empty.
        return Ok(1..=count);
    }

    let last: i32 = diesel::insert_into(id_counter::table)
        .values((
            id_counter::guild_id.eq(guild_id),
            id_counter::kind.eq(format!("{table:?}")),
            id_counter::value.eq(count),
        ))
        .on_conflict((id_counter::guild_id, id_counter::kind))
        .do_update()
        .set(id_counter::value.eq(id_counter::value + excluded(id_counter::value)))
        .returning(id_counter::value)
        .get_result(connection)
        .await?;

    Ok(last - count + 1..=last)
}

/// Gives out the next ID for a table in a server, like [`next_ids`].
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn next_id(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    table: CountedTable,
) -> diesel::QueryResult<i32> {
    Ok(*next_ids(connection, guild_id, table, 1).await?.end())
}

/// Reads a record ID that someone typed or that a button carried, with or without a leading `#`.
pub fn parse_record_id(value: &str) -> Option<i32> {
    let value = value.trim();
    let digits = value.strip_prefix('#').unwrap_or(value);

    if digits.len() > 10 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|id| *id >= 1)
}
