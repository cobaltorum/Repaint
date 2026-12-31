use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::{CountedTable, next_id, tables::moderator_note};

use super::Note;
use crate::ids::{GuildId, UserId};

pub async fn count(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
) -> QueryResult<i64> {
    moderator_note::table
        .filter(moderator_note::guild_id.eq(guild_id.to_string()))
        .filter(moderator_note::target_id.eq(target_id.to_string()))
        .count()
        .get_result(connection)
        .await
}

/// Gets part of the notes on someone, newest first.
pub async fn list(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
    skipped: i64,
    limit: i64,
) -> QueryResult<Vec<Note>> {
    moderator_note::table
        .filter(moderator_note::guild_id.eq(guild_id.to_string()))
        .filter(moderator_note::target_id.eq(target_id.to_string()))
        .order((moderator_note::created_at.desc(), moderator_note::id.desc()))
        .offset(skipped)
        .limit(limit)
        .load(connection)
        .await
}

pub async fn add(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
    author_id: UserId,
    content: &str,
) -> QueryResult<Note> {
    let guild_id = guild_id.to_string();
    let id = next_id(connection, &guild_id, CountedTable::ModeratorNote).await?;
    diesel::insert_into(moderator_note::table)
        .values((
            moderator_note::id.eq(id),
            moderator_note::guild_id.eq(guild_id),
            moderator_note::target_id.eq(target_id.to_string()),
            moderator_note::author_id.eq(author_id.to_string()),
            moderator_note::content.eq(content),
        ))
        .returning(moderator_note::all_columns)
        .get_result(connection)
        .await
}

pub async fn edit(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: i32,
    content: &str,
) -> QueryResult<Option<Note>> {
    diesel::update(moderator_note::table)
        .filter(moderator_note::guild_id.eq(guild_id.to_string()))
        .filter(moderator_note::id.eq(id))
        .set((
            moderator_note::content.eq(content),
            moderator_note::updated_at.eq(Timestamp::now()),
        ))
        .returning(moderator_note::all_columns)
        .get_result(connection)
        .await
        .optional()
}

pub async fn remove(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: i32,
) -> QueryResult<Option<Note>> {
    diesel::delete(moderator_note::table)
        .filter(moderator_note::guild_id.eq(guild_id.to_string()))
        .filter(moderator_note::id.eq(id))
        .returning(moderator_note::all_columns)
        .get_result(connection)
        .await
        .optional()
}
