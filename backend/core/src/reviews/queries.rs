use diesel::{
    BoolExpressionMethods, ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, Queryable,
    dsl::{count_star, min},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::tables::{
    BanRequestStatus, MessageReportStatus, ban_request, message_report, review_reminder,
};
use twilight_model::id::marker::{ChannelMarker, GuildMarker, MessageMarker, UserMarker};

use super::Reviewed;
use crate::{
    ids::{GuildId, UserId},
    sql::SavedId,
};

/// What waits for a review in a server.
#[derive(Clone, Copy, Debug, Queryable)]
pub struct Waiting {
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    pub count: i64,
    pub oldest_at: Option<Timestamp>,
}

/// What waited the longest.
#[derive(Debug, Queryable)]
pub struct Oldest {
    pub id: i32,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub target_id: UserId,
    pub review_message_id: Option<SavedId<MessageMarker>>,
    /// None for ban requests, which don't save it.
    pub review_channel_id: Option<SavedId<ChannelMarker>>,
}

pub async fn waiting(
    connection: &mut AsyncPgConnection,
    what: Reviewed,
) -> QueryResult<Vec<Waiting>> {
    match what {
        Reviewed::Reports => {
            let pending = message_report::status.eq(MessageReportStatus::Pending);
            message_report::table
                .filter(pending)
                .group_by(message_report::guild_id)
                .select((
                    message_report::guild_id,
                    count_star(),
                    min(message_report::reported_at),
                ))
                .load(connection)
                .await
        }
        Reviewed::BanRequests => {
            let pending = ban_request::status.eq(BanRequestStatus::Pending);
            ban_request::table
                .filter(pending)
                .group_by(ban_request::guild_id)
                .select((
                    ban_request::guild_id,
                    count_star(),
                    min(ban_request::requested_at),
                ))
                .load(connection)
                .await
        }
    }
}

/// Notes that a reminder is sent now, unless the last one was after `last`.
pub async fn claim_reminder(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    what: Reviewed,
    now: Timestamp,
    last: Timestamp,
) -> QueryResult<bool> {
    let row = (
        review_reminder::guild_id.eq(guild_id.to_string()),
        review_reminder::kind.eq(what.reminder()),
        review_reminder::sent_at.eq(now),
    );
    let claim = diesel::insert_into(review_reminder::table)
        .values(row)
        .on_conflict((review_reminder::guild_id, review_reminder::kind))
        .do_update()
        .set(review_reminder::sent_at.eq(now));
    let claimed =
        diesel::query_dsl::methods::FilterDsl::filter(claim, review_reminder::sent_at.le(last));
    Ok(claimed.execute(connection).await? > 0)
}

pub async fn oldest(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    what: Reviewed,
) -> QueryResult<Option<Oldest>> {
    let guild_id = guild_id.to_string();
    match what {
        Reviewed::Reports => message_report::table
            .filter(message_report::guild_id.eq(guild_id))
            .filter(message_report::status.eq(MessageReportStatus::Pending))
            .order(message_report::reported_at)
            .select((
                message_report::id,
                message_report::author_id,
                message_report::review_message_id,
                message_report::review_channel_id,
            ))
            .first(connection)
            .await
            .optional(),
        Reviewed::BanRequests => {
            let found: Option<(i32, SavedId<UserMarker>, Option<SavedId<MessageMarker>>)> =
                ban_request::table
                    .filter(ban_request::guild_id.eq(guild_id))
                    .filter(ban_request::status.eq(BanRequestStatus::Pending))
                    .order(ban_request::requested_at)
                    .select((
                        ban_request::id,
                        ban_request::target_id,
                        ban_request::review_message_id,
                    ))
                    .first(connection)
                    .await
                    .optional()?;
            Ok(found.map(|(id, target_id, review_message_id)| Oldest {
                id,
                target_id: target_id.0,
                review_message_id,
                review_channel_id: None,
            }))
        }
    }
}

/// Gets the IDs of everything that waits in a server, oldest first.
pub async fn open(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    what: Reviewed,
) -> QueryResult<Vec<i32>> {
    let guild_id = guild_id.to_string();
    match what {
        Reviewed::Reports => {
            message_report::table
                .filter(message_report::guild_id.eq(guild_id))
                .filter(message_report::status.eq(MessageReportStatus::Pending))
                .order(message_report::id)
                .select(message_report::id)
                .load(connection)
                .await
        }
        Reviewed::BanRequests => {
            ban_request::table
                .filter(ban_request::guild_id.eq(guild_id))
                .filter(ban_request::status.eq(BanRequestStatus::Pending))
                .order(ban_request::id)
                .select(ban_request::id)
                .load(connection)
                .await
        }
    }
}

/// Counts how many of `ids` someone disregarded.
pub async fn count_disregarded(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    what: Reviewed,
    ids: &[i32],
    reviewer_id: UserId,
) -> QueryResult<i64> {
    let (guild_id, reviewer_id) = (guild_id.to_string(), reviewer_id.to_string());
    match what {
        Reviewed::Reports => {
            let own = message_report::guild_id
                .eq(guild_id)
                .and(message_report::id.eq_any(ids))
                .and(message_report::status.eq(MessageReportStatus::Disregarded))
                .and(message_report::resolved_by.eq(reviewer_id));
            message_report::table
                .filter(own)
                .count()
                .get_result(connection)
                .await
        }
        Reviewed::BanRequests => {
            let own = ban_request::guild_id
                .eq(guild_id)
                .and(ban_request::id.eq_any(ids))
                .and(ban_request::status.eq(BanRequestStatus::Disregarded))
                .and(ban_request::resolved_by.eq(reviewer_id));
            ban_request::table
                .filter(own)
                .count()
                .get_result(connection)
                .await
        }
    }
}
