use std::collections::HashMap;

use diesel::{
    ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, Queryable, upsert::excluded,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::tables::{channel_lock, channel_lock_expiration, lockdown_expiration};
use twilight_model::{
    guild::Permissions,
    id::marker::{ChannelMarker, GuildMarker, RoleMarker},
};

use super::StoredLock;
use crate::{
    ids::{ChannelId, GuildId, RoleId},
    sql::SavedId,
};

/// A lock or lockdown whose time is up.
#[derive(Clone, Copy, Debug, Queryable)]
pub struct Due {
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    /// The locked channel, or the one a lockdown started in.
    #[diesel(deserialize_as = SavedId<ChannelMarker>)]
    pub channel_id: ChannelId,
}

/// Gets what a channel's locks changed, by role.
pub async fn stored(
    connection: &mut AsyncPgConnection,
    channel_id: ChannelId,
) -> QueryResult<HashMap<RoleId, StoredLock>> {
    let rows: Vec<(SavedId<RoleMarker>, i64, i64, bool)> = channel_lock::table
        .filter(channel_lock::channel_id.eq(channel_id.to_string()))
        .select((
            channel_lock::role_id,
            channel_lock::denied,
            channel_lock::allowed,
            channel_lock::created,
        ))
        .load(connection)
        .await?;
    let bits = |saved: i64| Permissions::from_bits_retain(saved as u64);
    let rows = rows.into_iter();
    Ok(rows
        .map(|(role_id, denied, allowed, is_created)| {
            let lock = StoredLock {
                denied: bits(denied),
                allowed: bits(allowed),
                is_created,
            };
            (role_id.0, lock)
        })
        .collect())
}

pub async fn store(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    channel_id: ChannelId,
    locks: impl Iterator<Item = (RoleId, StoredLock)>,
) -> QueryResult<usize> {
    let rows: Vec<_> = locks
        .map(|(role_id, lock)| {
            (
                channel_lock::channel_id.eq(channel_id.to_string()),
                channel_lock::role_id.eq(role_id.to_string()),
                channel_lock::guild_id.eq(guild_id.to_string()),
                channel_lock::denied.eq(lock.denied.bits() as i64),
                channel_lock::allowed.eq(lock.allowed.bits() as i64),
                channel_lock::created.eq(lock.is_created),
            )
        })
        .collect();
    diesel::insert_into(channel_lock::table)
        .values(rows)
        .on_conflict((channel_lock::channel_id, channel_lock::role_id))
        .do_update()
        .set((
            channel_lock::denied.eq(excluded(channel_lock::denied)),
            channel_lock::allowed.eq(excluded(channel_lock::allowed)),
            channel_lock::created.eq(excluded(channel_lock::created)),
        ))
        .execute(connection)
        .await
}

/// Forgets what locks changed for some roles.
pub async fn forget_roles(
    connection: &mut AsyncPgConnection,
    channel_id: ChannelId,
    roles: &[RoleId],
) -> QueryResult<usize> {
    let roles: Vec<_> = roles.iter().map(ToString::to_string).collect();
    diesel::delete(channel_lock::table)
        .filter(channel_lock::channel_id.eq(channel_id.to_string()))
        .filter(channel_lock::role_id.eq_any(roles))
        .execute(connection)
        .await
}

/// Forgets everything about a channel's locks.
pub async fn forget(connection: &mut AsyncPgConnection, channel_id: ChannelId) -> QueryResult<()> {
    diesel::delete(channel_lock::table)
        .filter(channel_lock::channel_id.eq(channel_id.to_string()))
        .execute(connection)
        .await?;
    forget_end(connection, channel_id).await
}

pub async fn forget_end(
    connection: &mut AsyncPgConnection,
    channel_id: ChannelId,
) -> QueryResult<()> {
    diesel::delete(channel_lock_expiration::table)
        .filter(channel_lock_expiration::channel_id.eq(channel_id.to_string()))
        .execute(connection)
        .await
        .map(drop)
}

/// Sets when a channel is unlocked.
pub async fn set_end(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    channel_id: ChannelId,
    at: Timestamp,
) -> QueryResult<()> {
    use channel_lock_expiration as expiration;

    diesel::insert_into(expiration::table)
        .values((
            expiration::channel_id.eq(channel_id.to_string()),
            expiration::guild_id.eq(guild_id.to_string()),
            expiration::expires_at.eq(at),
        ))
        .on_conflict(expiration::channel_id)
        .do_update()
        .set(expiration::expires_at.eq(at))
        .execute(connection)
        .await
        .map(drop)
}

/// Tries to unlock a channel again later, unless it was given another end meanwhile.
pub async fn retry_end(
    connection: &mut AsyncPgConnection,
    due: Due,
    at: Timestamp,
) -> QueryResult<()> {
    use channel_lock_expiration as expiration;

    diesel::insert_into(expiration::table)
        .values((
            expiration::channel_id.eq(due.channel_id.to_string()),
            expiration::guild_id.eq(due.guild_id.to_string()),
            expiration::expires_at.eq(at),
        ))
        .on_conflict_do_nothing()
        .execute(connection)
        .await
        .map(drop)
}

/// Gets the locks whose time is up in some servers.
pub async fn due(
    connection: &mut AsyncPgConnection,
    guilds: &[String],
    limit: i64,
) -> QueryResult<Vec<Due>> {
    use channel_lock_expiration as expiration;

    expiration::table
        .filter(expiration::guild_id.eq_any(guilds))
        .filter(expiration::expires_at.le(Timestamp::now()))
        .select((expiration::guild_id, expiration::channel_id))
        .limit(limit)
        .load(connection)
        .await
}

/// Takes the end of a lock, so it's only ended once. False means that it was changed meanwhile.
pub async fn claim(connection: &mut AsyncPgConnection, channel_id: ChannelId) -> QueryResult<bool> {
    use channel_lock_expiration as expiration;

    let claimed = diesel::delete(expiration::table)
        .filter(expiration::channel_id.eq(channel_id.to_string()))
        .filter(expiration::expires_at.le(Timestamp::now()))
        .execute(connection)
        .await?;
    Ok(claimed > 0)
}

/// Sets when a server's lockdown ends, and where that's announced.
pub async fn set_lockdown_end(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    channel_id: ChannelId,
    at: Timestamp,
) -> QueryResult<()> {
    use lockdown_expiration as expiration;

    diesel::insert_into(expiration::table)
        .values((
            expiration::guild_id.eq(guild_id.to_string()),
            expiration::starting_channel_id.eq(channel_id.to_string()),
            expiration::expires_at.eq(at),
        ))
        .on_conflict(expiration::guild_id)
        .do_update()
        .set((
            expiration::starting_channel_id.eq(excluded(expiration::starting_channel_id)),
            expiration::expires_at.eq(excluded(expiration::expires_at)),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Tries to end a lockdown again later, unless another started meanwhile.
pub async fn retry_lockdown_end(
    connection: &mut AsyncPgConnection,
    due: Due,
    at: Timestamp,
) -> QueryResult<()> {
    use lockdown_expiration as expiration;

    diesel::insert_into(expiration::table)
        .values((
            expiration::guild_id.eq(due.guild_id.to_string()),
            expiration::starting_channel_id.eq(due.channel_id.to_string()),
            expiration::expires_at.eq(at),
        ))
        .on_conflict_do_nothing()
        .execute(connection)
        .await
        .map(drop)
}

pub async fn forget_lockdown_end(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
) -> QueryResult<()> {
    diesel::delete(lockdown_expiration::table)
        .filter(lockdown_expiration::guild_id.eq(guild_id.to_string()))
        .execute(connection)
        .await
        .map(drop)
}

/// Gets the servers whose lockdown should end.
pub async fn due_lockdowns(
    connection: &mut AsyncPgConnection,
    guilds: &[String],
) -> QueryResult<Vec<Due>> {
    use lockdown_expiration as expiration;

    expiration::table
        .filter(expiration::guild_id.eq_any(guilds))
        .filter(expiration::expires_at.le(Timestamp::now()))
        .select((expiration::guild_id, expiration::starting_channel_id))
        .load(connection)
        .await
}

/// Takes the end of a lockdown, so it's only ended once.
pub async fn claim_lockdown(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
) -> QueryResult<bool> {
    use lockdown_expiration as expiration;

    let claimed: Option<String> = diesel::delete(expiration::table)
        .filter(expiration::guild_id.eq(guild_id.to_string()))
        .filter(expiration::expires_at.le(Timestamp::now()))
        .returning(expiration::guild_id)
        .get_result(connection)
        .await
        .optional()?;
    Ok(claimed.is_some())
}
