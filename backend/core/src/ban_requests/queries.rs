use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, dsl::now};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::{
    Database, Error,
    tables::{BanRequestStatus, ban_request},
};

use super::BanRequest;
use crate::{
    ids::{GuildId, MessageId, UserId},
    sql,
};

/// What came of storing a request.
pub enum Stored {
    New(BanRequest),
    /// One about the same user still waits.
    Existing(BanRequest),
    /// As many as the server's plan allows wait.
    Full,
}

pub struct NewRequest<'a> {
    pub id: i32,
    pub guild_id: GuildId,
    pub target_id: UserId,
    pub requested_by: UserId,
    pub expires_at: Option<Timestamp>,
    pub reason: Option<&'a str>,
}

/// Saves a request, unless there's one about the same user or too many wait.
pub async fn store(database: &Database, new: NewRequest<'_>, limit: i64) -> Result<Stored, Error> {
    let mut connection = database.get().await?;
    let (guild_id, target_id) = (new.guild_id.to_string(), new.target_id.to_string());
    let stored = connection
        .transaction(async |connection| {
            sql::lock(connection, &format!("{guild_id}:{target_id}")).await?;
            let pending = || {
                ban_request::table
                    .filter(ban_request::guild_id.eq(&guild_id))
                    .filter(ban_request::status.eq(BanRequestStatus::Pending))
            };
            let existing = pending()
                .filter(ban_request::target_id.eq(&target_id))
                .first(connection)
                .await
                .optional()?;
            if let Some(existing) = existing {
                return Ok(Stored::Existing(existing));
            }

            // This keeps two new requests from both passing the limit.
            sql::lock(connection, &format!("ban_requests:{guild_id}")).await?;
            let count: i64 = pending().count().get_result(connection).await?;
            if count >= limit {
                return Ok(Stored::Full);
            }
            let row = (
                ban_request::id.eq(new.id),
                ban_request::guild_id.eq(&guild_id),
                ban_request::target_id.eq(&target_id),
                ban_request::requested_by.eq(new.requested_by.to_string()),
                ban_request::expires_at.eq(new.expires_at),
                ban_request::reason.eq(new.reason),
            );
            diesel::insert_into(ban_request::table)
                .values(row)
                .get_result(connection)
                .await
                .map(Stored::New)
        })
        .await?;
    Ok(stored)
}

pub async fn find(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: i32,
) -> QueryResult<Option<BanRequest>> {
    ban_request::table
        .filter(ban_request::guild_id.eq(guild_id.to_string()))
        .filter(ban_request::id.eq(id))
        .first(connection)
        .await
        .optional()
}

/// The request's row, if it still waits.
macro_rules! pending {
    ($request:expr) => {
        ban_request::table
            .filter(ban_request::guild_id.eq($request.guild_id.to_string()))
            .filter(ban_request::id.eq($request.id))
            .filter(ban_request::status.eq(BanRequestStatus::Pending))
    };
}

pub async fn delete_pending(
    connection: &mut AsyncPgConnection,
    request: &BanRequest,
) -> QueryResult<usize> {
    diesel::delete(pending!(request)).execute(connection).await
}

/// Notes that Repaint timed the target out, or gets none when the request was closed meanwhile.
pub async fn mark_timed_out(
    connection: &mut AsyncPgConnection,
    request: &BanRequest,
) -> QueryResult<Option<BanRequest>> {
    diesel::update(pending!(request))
        .set(ban_request::target_timed_out.eq(true))
        .get_result(connection)
        .await
        .optional()
}

/// Saves where a request is reviewed, or gets none when it was closed meanwhile.
pub async fn set_review_message(
    connection: &mut AsyncPgConnection,
    request: &BanRequest,
    id: MessageId,
) -> QueryResult<Option<BanRequest>> {
    diesel::update(pending!(request))
        .set(ban_request::review_message_id.eq(id.to_string()))
        .get_result(connection)
        .await
        .optional()
}

/// Closes a request, or gets none when someone else did first.
pub async fn close(
    connection: &mut AsyncPgConnection,
    request: &BanRequest,
    status: BanRequestStatus,
    reviewer_id: UserId,
    reason: Option<&str>,
) -> QueryResult<Option<BanRequest>> {
    diesel::update(pending!(request))
        .set((
            ban_request::status.eq(status),
            ban_request::review_reason.eq(reason),
            ban_request::resolved_by.eq(reviewer_id.to_string()),
            ban_request::resolved_at.eq(now),
        ))
        .get_result(connection)
        .await
        .optional()
}

/// Opens an accepted request again, since its ban failed.
pub async fn reopen(
    connection: &mut AsyncPgConnection,
    request: &BanRequest,
) -> QueryResult<usize> {
    diesel::update(ban_request::table)
        .filter(ban_request::guild_id.eq(request.guild_id.to_string()))
        .filter(ban_request::id.eq(request.id))
        .filter(ban_request::status.eq(BanRequestStatus::Accepted))
        .set((
            ban_request::status.eq(BanRequestStatus::Pending),
            ban_request::review_reason.eq(None::<String>),
            ban_request::resolved_by.eq(None::<String>),
            ban_request::resolved_at.eq(None::<Timestamp>),
        ))
        .execute(connection)
        .await
}

pub async fn set_infraction(
    connection: &mut AsyncPgConnection,
    request: &BanRequest,
    infraction_id: i32,
) -> QueryResult<BanRequest> {
    diesel::update(ban_request::table)
        .filter(ban_request::guild_id.eq(request.guild_id.to_string()))
        .filter(ban_request::id.eq(request.id))
        .set(ban_request::infraction_id.eq(infraction_id))
        .get_result(connection)
        .await
}

/// Closes every request about someone who was banned another way.
pub async fn resolve_about(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
    own_id: UserId,
) -> QueryResult<Vec<BanRequest>> {
    diesel::update(ban_request::table)
        .filter(ban_request::guild_id.eq(guild_id.to_string()))
        .filter(ban_request::target_id.eq(target_id.to_string()))
        .filter(ban_request::status.eq(BanRequestStatus::Pending))
        .set((
            ban_request::status.eq(BanRequestStatus::Resolved),
            ban_request::review_reason.eq("Resolved automatically from a user ban."),
            ban_request::resolved_by.eq(own_id.to_string()),
            ban_request::resolved_at.eq(now),
        ))
        .get_results(connection)
        .await
}
