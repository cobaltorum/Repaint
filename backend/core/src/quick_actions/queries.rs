use diesel::{ExpressionMethods, QueryDsl, QueryResult, Queryable};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use repaint_database::tables::{quick_mute, quick_purge};

use crate::ids::{GuildId, UserId};

/// A reaction that mutes whoever wrote the message.
#[derive(Clone, Debug, Queryable)]
pub struct QuickMute {
    pub reaction: String,
    /// How long it lasts, in milliseconds.
    pub duration_ms: i64,
    pub reason: String,
    /// How many of their messages go too.
    pub purge_amount: i32,
}

/// A reaction that deletes the latest messages of whoever wrote the message.
#[derive(Clone, Debug, Queryable)]
pub struct QuickPurge {
    pub reaction: String,
    pub purge_amount: i32,
}

pub async fn mutes(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
) -> QueryResult<Vec<QuickMute>> {
    quick_mute::table
        .filter(quick_mute::guild_id.eq(guild_id.to_string()))
        .filter(quick_mute::user_id.eq(user_id.to_string()))
        .order(quick_mute::reaction)
        .select((
            quick_mute::reaction,
            quick_mute::duration_ms,
            quick_mute::reason,
            quick_mute::purge_amount,
        ))
        .load(connection)
        .await
}

pub async fn purges(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
) -> QueryResult<Vec<QuickPurge>> {
    quick_purge::table
        .filter(quick_purge::guild_id.eq(guild_id.to_string()))
        .filter(quick_purge::user_id.eq(user_id.to_string()))
        .order(quick_purge::reaction)
        .select((quick_purge::reaction, quick_purge::purge_amount))
        .load(connection)
        .await
}

pub async fn add_mute(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    new: &QuickMute,
) -> QueryResult<()> {
    diesel::insert_into(quick_mute::table)
        .values((
            quick_mute::guild_id.eq(guild_id.to_string()),
            quick_mute::user_id.eq(user_id.to_string()),
            quick_mute::reaction.eq(&new.reaction),
            quick_mute::duration_ms.eq(new.duration_ms),
            quick_mute::reason.eq(&new.reason),
            quick_mute::purge_amount.eq(new.purge_amount),
        ))
        .execute(connection)
        .await
        .map(drop)
}

pub async fn add_purge(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    new: &QuickPurge,
) -> QueryResult<()> {
    diesel::insert_into(quick_purge::table)
        .values((
            quick_purge::guild_id.eq(guild_id.to_string()),
            quick_purge::user_id.eq(user_id.to_string()),
            quick_purge::reaction.eq(&new.reaction),
            quick_purge::purge_amount.eq(new.purge_amount),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Removes a member's quick mute, or all of them, and gets how many there were.
pub async fn remove_mutes(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    reaction: Option<&str>,
) -> QueryResult<usize> {
    let own = diesel::delete(quick_mute::table)
        .filter(quick_mute::guild_id.eq(guild_id.to_string()))
        .filter(quick_mute::user_id.eq(user_id.to_string()));
    match reaction {
        Some(reaction) => {
            let own = own.filter(quick_mute::reaction.eq(reaction));
            own.execute(connection).await
        }
        None => own.execute(connection).await,
    }
}

/// Removes a member's quick purge, or all of them, and gets how many there were.
pub async fn remove_purges(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    reaction: Option<&str>,
) -> QueryResult<usize> {
    let own = diesel::delete(quick_purge::table)
        .filter(quick_purge::guild_id.eq(guild_id.to_string()))
        .filter(quick_purge::user_id.eq(user_id.to_string()));
    match reaction {
        Some(reaction) => {
            let own = own.filter(quick_purge::reaction.eq(reaction));
            own.execute(connection).await
        }
        None => own.execute(connection).await,
    }
}
