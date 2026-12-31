use diesel::{
    ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, sql_query, sql_types::Text,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use repaint_database::{
    Database, Error,
    tables::{config, user_config},
};
use serde_json::Value;

use super::GUILD_CHANGED;

/// Gets a server's saved settings, saving `default` first when it has none.
pub async fn guild(database: &Database, id: &str, default: &Value) -> Result<Value, Error> {
    let mut connection = database.get().await?;
    let saved = config::table.find(id).select(config::data);

    if let Some(found) = saved.first(&mut connection).await.optional()? {
        return Ok(found);
    }
    // Someone else may be saving them at the same time, so theirs are read back.
    diesel::insert_into(config::table)
        .values((config::id.eq(id), config::data.eq(default)))
        .on_conflict_do_nothing()
        .execute(&mut connection)
        .await?;
    Ok(saved.first(&mut connection).await?)
}

/// Gets a user's saved settings.
pub async fn user(database: &Database, id: &str) -> Result<Option<Value>, Error> {
    let mut connection = database.get().await?;
    let saved = user_config::table.find(id).select(user_config::data);

    Ok(saved.first(&mut connection).await.optional()?)
}

/// Gets a server's saved settings, or `default`, and keeps others from saving them until the
/// transaction ends.
pub async fn lock_guild(
    connection: &mut AsyncPgConnection,
    id: &str,
    default: &Value,
) -> QueryResult<Value> {
    let saved = config::table.find(id).select(config::data).for_update();
    let saved: Option<Value> = saved.first(connection).await.optional()?;
    Ok(saved.unwrap_or_else(|| default.clone()))
}

/// Saves a server's settings, and tells every program once the transaction ends.
pub async fn save_guild(
    connection: &mut AsyncPgConnection,
    id: &str,
    data: &Value,
) -> QueryResult<()> {
    diesel::insert_into(config::table)
        .values((config::id.eq(id), config::data.eq(data)))
        .on_conflict(config::id)
        .do_update()
        .set(config::data.eq(data))
        .execute(connection)
        .await?;
    sql_query("SELECT pg_notify($1, $2)")
        .bind::<Text, _>(GUILD_CHANGED)
        .bind::<Text, _>(id)
        .execute(connection)
        .await
        .map(drop)
}
