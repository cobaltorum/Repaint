use diesel::{
    ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, sql_query, sql_types::Text,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::tables::{
    application_command_deployment as everywhere, guild_application_command_deployment as guilds,
};
use serde_json::Value;

/// The commands that were registered, and when.
#[derive(Clone, Debug, diesel::Queryable)]
pub struct Row {
    pub hash: String,
    pub ids: Value,
    pub deployed_at: Timestamp,
}

/// Waits for other copies of Repaint that are registering the same commands. The transaction's
/// end lets them go on.
pub async fn lock(connection: &mut AsyncPgConnection, key: &str) -> QueryResult<()> {
    sql_query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind::<Text, _>(key)
        .execute(connection)
        .await
        .map(drop)
}

pub async fn guild_deployment(
    connection: &mut AsyncPgConnection,
    application_id: &str,
    guild_id: &str,
) -> QueryResult<Option<Row>> {
    guilds::table
        .filter(guilds::application_id.eq(application_id))
        .filter(guilds::guild_id.eq(guild_id))
        .select((
            guilds::command_hash,
            guilds::command_ids,
            guilds::deployed_at,
        ))
        .first(connection)
        .await
        .optional()
}

pub async fn save_guild_deployment(
    connection: &mut AsyncPgConnection,
    application_id: &str,
    guild_id: &str,
    commands: &Value,
    row: &Row,
) -> QueryResult<()> {
    let values = (
        guilds::command_hash.eq(&row.hash),
        guilds::commands.eq(commands),
        guilds::command_ids.eq(&row.ids),
        guilds::deployed_at.eq(row.deployed_at),
    );
    diesel::insert_into(guilds::table)
        .values((
            guilds::application_id.eq(application_id),
            guilds::guild_id.eq(guild_id),
            values,
        ))
        .on_conflict((guilds::application_id, guilds::guild_id))
        .do_update()
        .set(values)
        .execute(connection)
        .await
        .map(drop)
}

/// Gets the hash of the commands registered everywhere.
pub async fn global_hash(
    connection: &mut AsyncPgConnection,
    application_id: &str,
) -> QueryResult<Option<String>> {
    everywhere::table
        .filter(everywhere::application_id.eq(application_id))
        .select(everywhere::command_hash)
        .first(connection)
        .await
        .optional()
}

/// Saves that no commands are registered everywhere.
pub async fn save_no_globals(
    connection: &mut AsyncPgConnection,
    application_id: &str,
    hash: &str,
) -> QueryResult<()> {
    let values = (
        everywhere::command_hash.eq(hash),
        everywhere::commands.eq(Value::Array(Vec::new())),
        everywhere::command_ids.eq(Value::Object(serde_json::Map::new())),
        everywhere::deployed_at.eq(Timestamp::now()),
    );
    diesel::insert_into(everywhere::table)
        .values((
            everywhere::application_id.eq(application_id),
            values.clone(),
        ))
        .on_conflict(everywhere::application_id)
        .do_update()
        .set(values)
        .execute(connection)
        .await
        .map(drop)
}
