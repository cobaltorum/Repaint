use diesel::{ExpressionMethods, OptionalExtension, QueryDsl};
use diesel_async::RunQueryDsl;
use repaint_database::{
    Database, Error,
    tables::{config, user_config},
};
use serde_json::Value;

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
