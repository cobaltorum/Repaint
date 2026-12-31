use diesel::{ExpressionMethods, Insertable, dsl::sql, sql_types::Timestamptz, upsert::excluded};
use diesel_async::RunQueryDsl;
use jiff::Timestamp;
use repaint_database::{Database, Error, tables::bot_error};

#[derive(Clone, Debug, Insertable)]
#[diesel(table_name = bot_error)]
pub struct NewEntry {
    pub id: String,
    pub guild_id: String,
    pub title: &'static str,
    pub description: &'static str,
    pub solution: &'static str,
    pub operation: String,
    pub code: &'static str,
    pub channel_id: Option<String>,
    pub target_id: Option<String>,
    pub response_key: Option<String>,
    pub rule_id: Option<String>,
    pub occurrences: i32,
    pub first_seen_at: Timestamp,
    pub last_seen_at: Timestamp,
}

/// Saves entries, counting toward the ones that are there already.
pub async fn save(database: &Database, entries: &[NewEntry]) -> Result<(), Error> {
    let mut connection = database.get().await?;

    diesel::insert_into(bot_error::table)
        .values(entries)
        .on_conflict(bot_error::id)
        .do_update()
        .set((
            bot_error::occurrences.eq(bot_error::occurrences + excluded(bot_error::occurrences)),
            bot_error::first_seen_at.eq(sql::<Timestamptz>(
                r#"least("BotError".first_seen_at, excluded.first_seen_at)"#,
            )),
            bot_error::last_seen_at.eq(sql::<Timestamptz>(
                r#"greatest("BotError".last_seen_at, excluded.last_seen_at)"#,
            )),
        ))
        .execute(&mut connection)
        .await?;
    Ok(())
}
