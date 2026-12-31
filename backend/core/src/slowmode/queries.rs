use diesel::{ExpressionMethods, QueryDsl, QueryResult};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::tables::adaptive_slowmode;
use twilight_model::id::marker::{ChannelMarker, GuildMarker};

use super::Raised;
use crate::{
    ids::{ChannelId, GuildId},
    sql::SavedId,
};

type Row = (
    SavedId<ChannelMarker>,
    SavedId<GuildMarker>,
    i32,
    i32,
    Timestamp,
);

/// Gets every channel that Repaint slowed down.
pub async fn all(
    connection: &mut AsyncPgConnection,
) -> QueryResult<Vec<(ChannelId, GuildId, Raised)>> {
    let rows: Vec<Row> = adaptive_slowmode::table
        .select((
            adaptive_slowmode::channel_id,
            adaptive_slowmode::guild_id,
            adaptive_slowmode::original_seconds,
            adaptive_slowmode::current_seconds,
            adaptive_slowmode::changed_at,
        ))
        .load(connection)
        .await?;
    let rows = rows.into_iter();
    Ok(rows
        .map(|(channel_id, guild_id, original, current, changed_at)| {
            let raised = Raised {
                original: original.cast_unsigned(),
                current: current.cast_unsigned(),
                changed_at,
            };
            (channel_id.0, guild_id.0, raised)
        })
        .collect())
}

pub async fn save(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    channel_id: ChannelId,
    raised: Raised,
) -> QueryResult<()> {
    let current = adaptive_slowmode::current_seconds.eq(raised.current.cast_signed());
    let changed_at = adaptive_slowmode::changed_at.eq(raised.changed_at);
    diesel::insert_into(adaptive_slowmode::table)
        .values((
            adaptive_slowmode::channel_id.eq(channel_id.to_string()),
            adaptive_slowmode::guild_id.eq(guild_id.to_string()),
            adaptive_slowmode::original_seconds.eq(raised.original.cast_signed()),
            current,
        ))
        .on_conflict(adaptive_slowmode::channel_id)
        .do_update()
        .set((current, changed_at))
        .execute(connection)
        .await
        .map(drop)
}

pub async fn forget(connection: &mut AsyncPgConnection, channel_id: ChannelId) -> QueryResult<()> {
    diesel::delete(adaptive_slowmode::table.find(channel_id.to_string()))
        .execute(connection)
        .await
        .map(drop)
}
