use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use repaint_database::tables::{highlight, highlight_channel_scope};

use super::{Own, Scope};
use crate::ids::{ChannelId, GuildId, UserId};

/// A member, their patterns, and whose messages don't count for them.
pub type Row = (String, Option<Vec<String>>, Option<Vec<String>>);

/// Gets what everyone in a server follows, without the channels.
pub async fn all(connection: &mut AsyncPgConnection, guild_id: GuildId) -> QueryResult<Vec<Row>> {
    highlight::table
        .filter(highlight::guild_id.eq(guild_id.to_string()))
        .select((
            highlight::user_id,
            highlight::patterns,
            highlight::user_blacklist,
        ))
        .load(connection)
        .await
}

/// Gets everyone's channels in a server, each with who it's for and what it does.
pub async fn all_scopes(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
) -> QueryResult<Vec<(String, String, i32)>> {
    highlight_channel_scope::table
        .filter(highlight_channel_scope::guild_id.eq(guild_id.to_string()))
        .select((
            highlight_channel_scope::user_id,
            highlight_channel_scope::channel_id,
            highlight_channel_scope::type_,
        ))
        .load(connection)
        .await
}

pub async fn own(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
) -> QueryResult<Own> {
    let saved = highlight::table
        .find((user_id.to_string(), guild_id.to_string()))
        .select((highlight::patterns, highlight::user_blacklist))
        .first::<(Option<Vec<String>>, Option<Vec<String>>)>(connection)
        .await
        .optional()?;
    let (patterns, blocked) = saved.unwrap_or_default();
    let scopes = highlight_channel_scope::table
        .filter(highlight_channel_scope::guild_id.eq(guild_id.to_string()))
        .filter(highlight_channel_scope::user_id.eq(user_id.to_string()))
        .select((
            highlight_channel_scope::channel_id,
            highlight_channel_scope::type_,
        ))
        .load::<(String, i32)>(connection)
        .await?;
    let scopes = scopes.into_iter();
    Ok(Own {
        patterns: patterns.unwrap_or_default(),
        blocked: blocked.unwrap_or_default(),
        channels: scopes
            .filter_map(|(id, kind)| Some((id, Scope::from_number(kind)?)))
            .collect(),
    })
}

pub async fn set_patterns(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    patterns: &[String],
) -> QueryResult<()> {
    diesel::insert_into(highlight::table)
        .values((
            highlight::guild_id.eq(guild_id.to_string()),
            highlight::user_id.eq(user_id.to_string()),
            highlight::patterns.eq(patterns),
        ))
        .on_conflict((highlight::user_id, highlight::guild_id))
        .do_update()
        .set(highlight::patterns.eq(patterns))
        .execute(connection)
        .await
        .map(drop)
}

pub async fn set_blocked(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    blocked: &[String],
) -> QueryResult<()> {
    diesel::insert_into(highlight::table)
        .values((
            highlight::guild_id.eq(guild_id.to_string()),
            highlight::user_id.eq(user_id.to_string()),
            highlight::user_blacklist.eq(blocked),
        ))
        .on_conflict((highlight::user_id, highlight::guild_id))
        .do_update()
        .set(highlight::user_blacklist.eq(blocked))
        .execute(connection)
        .await
        .map(drop)
}

pub async fn add_channel(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    channel_id: ChannelId,
    scope: Scope,
) -> QueryResult<()> {
    // Channels belong to the member's settings, which may not be there yet.
    diesel::insert_into(highlight::table)
        .values((
            highlight::guild_id.eq(guild_id.to_string()),
            highlight::user_id.eq(user_id.to_string()),
        ))
        .on_conflict_do_nothing()
        .execute(connection)
        .await?;
    diesel::insert_into(highlight_channel_scope::table)
        .values((
            highlight_channel_scope::guild_id.eq(guild_id.to_string()),
            highlight_channel_scope::user_id.eq(user_id.to_string()),
            highlight_channel_scope::channel_id.eq(channel_id.to_string()),
            highlight_channel_scope::type_.eq(scope as i32),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Removes one of a member's channels, or all of them.
pub async fn remove_channels(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
    channel_id: Option<ChannelId>,
) -> QueryResult<()> {
    let own = diesel::delete(highlight_channel_scope::table)
        .filter(highlight_channel_scope::guild_id.eq(guild_id.to_string()))
        .filter(highlight_channel_scope::user_id.eq(user_id.to_string()));
    let removed = match channel_id {
        Some(id) => {
            let own = own.filter(highlight_channel_scope::channel_id.eq(id.to_string()));
            own.execute(connection).await
        }
        None => own.execute(connection).await,
    };
    removed.map(drop)
}

/// Removes everything a member set up, their channels included.
pub async fn clear(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    user_id: UserId,
) -> QueryResult<()> {
    diesel::delete(highlight::table.find((user_id.to_string(), guild_id.to_string())))
        .execute(connection)
        .await
        .map(drop)
}
