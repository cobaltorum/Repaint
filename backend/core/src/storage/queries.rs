use diesel::sql_types::BigInt;
use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, dsl::sql};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use repaint_database::tables::{UsageKind, guild_storage_usage};

use crate::ids::GuildId;

/// Gets how many bytes a server stores.
pub async fn usage(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    kind: UsageKind,
) -> QueryResult<i64> {
    let used = guild_storage_usage::table
        .find((guild_id.to_string(), kind))
        .select(guild_storage_usage::bytes)
        .first(connection)
        .await
        .optional()?;
    Ok(used.unwrap_or_default())
}

/// Counts bytes that were stored, or with a negative number deleted.
pub async fn add_usage(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    kind: UsageKind,
    change: i64,
) -> QueryResult<()> {
    if change == 0 {
        return Ok(());
    }
    let bytes = sql::<BigInt>(r#"greatest(0, "GuildStorageUsage"."bytes" + "#)
        .bind::<BigInt, _>(change)
        .sql(")");
    diesel::insert_into(guild_storage_usage::table)
        .values((
            guild_storage_usage::guild_id.eq(guild_id),
            guild_storage_usage::kind.eq(kind),
            guild_storage_usage::bytes.eq(change.max(0)),
        ))
        .on_conflict((guild_storage_usage::guild_id, guild_storage_usage::kind))
        .do_update()
        .set(guild_storage_usage::bytes.eq(bytes))
        .execute(connection)
        .await
        .map(drop)
}

/// Finds the servers that store at least so much.
pub async fn guilds_above(
    connection: &mut AsyncPgConnection,
    kind: UsageKind,
    bytes: i64,
) -> QueryResult<Vec<String>> {
    guild_storage_usage::table
        .filter(guild_storage_usage::kind.eq(kind))
        .filter(guild_storage_usage::bytes.ge(bytes))
        .select(guild_storage_usage::guild_id)
        .load(connection)
        .await
}
