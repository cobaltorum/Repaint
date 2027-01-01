use diesel::{
    BoolExpressionMethods, ExpressionMethods, IntoSql, NullableExpressionMethods,
    OptionalExtension, QueryDsl, QueryResult, QueryableByName,
    dsl::now,
    sql_query,
    sql_types::{Bool, Integer, Text},
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::{
    CountedTable, Database, Error, next_id,
    tables::{
        MessageDeletionSource, MessageReportAutoReason, MessageReportStatus, message_report as row,
    },
};
use twilight_model::id::marker::UserMarker;

use super::{Leaderboard, MessageReport, Part};
use crate::lib::{
    deletions::Attribution,
    utils::{self, ChannelId, GuildId, MessageId, SavedId, UserId},
};

/// What came of storing a report.
pub enum Stored {
    New(MessageReport),
    /// Others already reported the message, and this one joined them.
    Joined(MessageReport),
    /// They already reported it themselves.
    Existing(MessageReport),
    /// As many as the server's plan allows are open.
    Full,
}

pub struct NewReport {
    pub guild_id: GuildId,
    pub message_id: MessageId,
    pub channel_id: ChannelId,
    pub author_id: UserId,
    pub content: String,
    pub attachment_urls: Vec<String>,
    pub created_at: Timestamp,
    pub reference: Option<NewReference>,
    pub reporter_id: UserId,
    pub reason: Option<String>,
    pub ends_at: Option<Timestamp>,
}

/// The message that a reported one replies to.
pub struct NewReference {
    pub id: MessageId,
    pub channel_id: Option<ChannelId>,
    /// None when nothing more is known about it.
    pub message: Option<ReferenceMessage>,
}

pub struct ReferenceMessage {
    pub author_id: UserId,
    pub content: String,
    pub attachment_urls: Vec<String>,
    pub created_at: Timestamp,
}

fn url(guild_id: GuildId, channel_id: ChannelId, id: MessageId) -> String {
    format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
}

/// Saves a report, or adds its reporter to the one that's open about the same message.
pub async fn store(database: &Database, new: NewReport, limit: i64) -> Result<Stored, Error> {
    let mut connection = database.get().await?;
    let guild_id = new.guild_id.to_string();
    let message_id = new.message_id.to_string();
    let reporter_id = new.reporter_id.to_string();
    let stored = connection
        .transaction(async |connection| {
            utils::lock_key(connection, &format!("{guild_id}:{message_id}")).await?;
            let existing = pending_about(connection, new.guild_id, new.message_id).await?;
            if let Some(existing) = existing {
                if existing.is_reported_by(new.reporter_id) {
                    return Ok(Stored::Existing(existing));
                }

                let mut others = existing.additional_reporters.clone().unwrap_or_default();
                others.push(reporter_id.clone());

                return diesel::update(row::table)
                    .filter(row::guild_id.eq(&guild_id))
                    .filter(row::id.eq(existing.id))
                    .filter(row::status.eq(MessageReportStatus::Pending))
                    .set(row::additional_reporters.eq(others))
                    .get_result(connection)
                    .await
                    .map(Stored::Joined);
            }

            // This keeps two new reports from both passing the limit.
            utils::lock_key(connection, &format!("reports:{guild_id}")).await?;
            let open: i64 = row::table
                .filter(row::guild_id.eq(&guild_id))
                .filter(row::status.eq(MessageReportStatus::Pending))
                .count()
                .get_result(connection)
                .await?;
            if open >= limit {
                return Ok(Stored::Full);
            }

            let reference = new.reference.as_ref();
            let replied = reference.and_then(|reference| reference.message.as_ref());
            let reference_channel_id = reference.and_then(|reference| reference.channel_id);
            let reference_url = reference
                .and_then(|reference| Some(url(new.guild_id, reference.channel_id?, reference.id)));
            let reference_files = replied.map(|message| message.attachment_urls.as_slice());
            let own = (
                row::id.eq(next_id(connection, &guild_id, CountedTable::MessageReport).await?),
                row::guild_id.eq(&guild_id),
                row::message_id.eq(&message_id),
                row::channel_id.eq(new.channel_id.to_string()),
                row::author_id.eq(new.author_id.to_string()),
                row::message_url.eq(url(new.guild_id, new.channel_id, new.message_id)),
                row::message_content.eq(&new.content),
                row::attachment_urls.eq(&new.attachment_urls),
                row::message_created_at.eq(new.created_at),
                row::reported_by.eq(&reporter_id),
                row::report_reason.eq(&new.reason),
                row::auto_disregard_at.eq(new.ends_at),
            );

            let replied = (
                row::reference_id.eq(reference.map(|reference| reference.id.to_string())),
                row::reference_channel_id.eq(reference_channel_id.map(|id| id.to_string())),
                row::reference_author_id.eq(replied.map(|message| message.author_id.to_string())),
                row::reference_url.eq(reference_url),
                row::reference_content.eq(replied.map(|message| message.content.as_str())),
                row::reference_attachment_urls.eq(reference_files.unwrap_or_default()),
                row::reference_created_at.eq(replied.map(|message| message.created_at)),
            );

            diesel::insert_into(row::table)
                .values((own, replied))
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
) -> QueryResult<Option<MessageReport>> {
    row::table
        .filter(row::guild_id.eq(guild_id.to_string()))
        .filter(row::id.eq(id))
        .first(connection)
        .await
        .optional()
}

/// Gets the open report about a message.
pub async fn pending_about(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    message_id: MessageId,
) -> QueryResult<Option<MessageReport>> {
    row::table
        .filter(row::guild_id.eq(guild_id.to_string()))
        .filter(row::message_id.eq(message_id.to_string()))
        .filter(row::status.eq(MessageReportStatus::Pending))
        .first(connection)
        .await
        .optional()
}

/// The report's row, if it's still open.
macro_rules! pending {
    ($report:expr) => {
        row::table
            .filter(row::guild_id.eq($report.guild_id.to_string()))
            .filter(row::id.eq($report.id))
            .filter(row::status.eq(MessageReportStatus::Pending))
    };
}

pub async fn delete_pending(
    connection: &mut AsyncPgConnection,
    report: &MessageReport,
) -> QueryResult<usize> {
    diesel::delete(pending!(report)).execute(connection).await
}

/// Saves where a report is reviewed, or gets none when it was closed meanwhile.
pub async fn set_review_message(
    connection: &mut AsyncPgConnection,
    report: &MessageReport,
    channel_id: ChannelId,
    id: MessageId,
) -> QueryResult<Option<MessageReport>> {
    diesel::update(pending!(report))
        .set((
            row::review_message_id.eq(id.to_string()),
            row::review_channel_id.eq(channel_id.to_string()),
        ))
        .get_result(connection)
        .await
        .optional()
}

/// Closes a report, or gets none when someone else did first.
///
/// # Arguments
///
/// * `reason` - Why Repaint closed it by itself.
pub async fn close(
    connection: &mut AsyncPgConnection,
    report: &MessageReport,
    status: MessageReportStatus,
    reviewer_id: UserId,
    reason: Option<MessageReportAutoReason>,
) -> QueryResult<Option<MessageReport>> {
    diesel::update(pending!(report))
        .set((
            row::status.eq(status),
            row::resolved_by.eq(reviewer_id.to_string()),
            row::resolved_at.eq(now),
            row::auto_reason.eq(reason),
        ))
        .get_result(connection)
        .await
        .optional()
}

/// Closes the open reports about someone who was banned.
///
/// # Arguments
///
/// * `kept` - The report the ban came from, which its reviewer closes.
pub async fn resolve_about(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    author_id: UserId,
    own_id: UserId,
    kept: Option<i32>,
) -> QueryResult<Vec<MessageReport>> {
    diesel::update(row::table)
        .filter(row::guild_id.eq(guild_id.to_string()))
        .filter(row::author_id.eq(author_id.to_string()))
        .filter(row::status.eq(MessageReportStatus::Pending))
        // IDs start at 1.
        .filter(row::id.ne(kept.unwrap_or_default()))
        .set((
            row::status.eq(MessageReportStatus::AutoResolved),
            row::resolved_by.eq(own_id.to_string()),
            row::resolved_at.eq(now),
            row::auto_reason.eq(MessageReportAutoReason::AuthorBanned),
        ))
        .get_results(connection)
        .await
}

/// Closes every report nobody reviewed in time, in every server.
pub async fn expire(
    connection: &mut AsyncPgConnection,
    own_id: UserId,
) -> QueryResult<Vec<MessageReport>> {
    diesel::update(row::table)
        .filter(row::status.eq(MessageReportStatus::Pending))
        .filter(row::auto_disregard_at.le(Timestamp::now()))
        .set((
            row::status.eq(MessageReportStatus::AutoDisregarded),
            row::resolved_by.eq(own_id.to_string()),
            row::resolved_at.eq(now),
            row::auto_reason.eq(MessageReportAutoReason::Expired),
        ))
        .get_results(connection)
        .await
}

/// Saves the latest edit of a reported message. Edits can arrive out of order, and repeat.
pub async fn record_edit(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    message_id: MessageId,
    content: &str,
    edited_at: Timestamp,
) -> QueryResult<Vec<MessageReport>> {
    let is_newer = row::message_edited_at
        .is_null()
        .or(row::message_edited_at.lt(edited_at).assume_not_null());
    diesel::update(row::table)
        .filter(row::guild_id.eq(guild_id.to_string()))
        .filter(row::message_id.eq(message_id.to_string()))
        .filter(row::status.eq(MessageReportStatus::Pending))
        .filter(is_newer)
        .set((
            row::message_edited_content.eq(content),
            row::message_edited_at.eq(edited_at),
        ))
        .get_results(connection)
        .await
}

/// Gets the open reports about messages, or about replies to them, that aren't known to be
/// deleted.
pub async fn pending_with(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    channel_id: ChannelId,
    ids: &[MessageId],
) -> QueryResult<Vec<MessageReport>> {
    let ids: Vec<_> = ids.iter().map(ToString::to_string).collect();
    let channel_id = channel_id.to_string();
    let original = row::message_id
        .eq_any(&ids)
        .and(row::channel_id.eq(&channel_id))
        .and(row::message_deleted.eq(false));
    let reference = row::reference_id
        .assume_not_null()
        .eq_any(&ids)
        .and(row::reference_channel_id.assume_not_null().eq(&channel_id))
        .and(row::reference_deleted.eq(false));

    row::table
        .filter(row::guild_id.eq(guild_id.to_string()))
        .filter(row::status.eq(MessageReportStatus::Pending))
        .filter(original.nullable().or(reference.nullable()))
        .load(connection)
        .await
}

/// Notes who deleted one of a report's messages, or gets none when that was known already.
///
/// # Arguments
///
/// * `is_open` - Whether it only counts for a report that's still open.
pub async fn mark_deleted(
    connection: &mut AsyncPgConnection,
    report: &MessageReport,
    part: Part,
    by: Attribution,
    is_open: bool,
) -> QueryResult<Option<MessageReport>> {
    let actor_id = by.actor_id.map(|id| id.to_string());
    let source: MessageDeletionSource = by.source;
    let own = row::guild_id
        .eq(report.guild_id.to_string())
        .and(row::id.eq(report.id))
        .and(
            row::status
                .eq(MessageReportStatus::Pending)
                .or((!is_open).into_sql::<Bool>()),
        );

    match part {
        Part::Original => {
            diesel::update(row::table)
                .filter(own.and(row::message_deleted.eq(false)))
                .set((
                    row::message_deleted.eq(true),
                    row::message_deleted_by.eq(actor_id),
                    row::message_deleted_source.eq(source),
                ))
                .get_result(connection)
                .await
        }
        Part::Reference => {
            diesel::update(row::table)
                .filter(own.and(row::reference_deleted.eq(false)))
                .set((
                    row::reference_deleted.eq(true),
                    row::reference_deleted_by.eq(actor_id),
                    row::reference_deleted_source.eq(source),
                ))
                .get_result(connection)
                .await
        }
    }
    .optional()
}

/// A server's open reports, or only those about one member.
fn open(guild_id: GuildId, author_id: Option<UserId>) -> row::BoxedQuery<'static, diesel::pg::Pg> {
    let found = row::table
        .filter(row::guild_id.eq(guild_id.to_string()))
        .filter(row::status.eq(MessageReportStatus::Pending))
        .into_boxed();
    match author_id {
        Some(id) => found.filter(row::author_id.eq(id.to_string())),
        None => found,
    }
}

pub async fn count_open(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    author_id: Option<UserId>,
) -> QueryResult<i64> {
    let found = open(guild_id, author_id);
    found.count().get_result(connection).await
}

/// Gets part of a server's open reports, newest first.
pub async fn list_open(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    author_id: Option<UserId>,
    skipped: i64,
    limit: i64,
) -> QueryResult<Vec<MessageReport>> {
    open(guild_id, author_id)
        .order(row::reported_at.desc())
        .offset(skipped)
        .limit(limit)
        .load(connection)
        .await
}

/// Someone's place on a leaderboard.
#[derive(Debug, QueryableByName)]
pub struct Ranked {
    #[diesel(sql_type = Text)]
    pub id: SavedId<UserMarker>,
    #[diesel(sql_type = Integer)]
    pub count: i32,
    /// How many percent of their reports were right.
    #[diesel(sql_type = Integer)]
    pub score: i32,
}

pub async fn leaderboard(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    leaderboard: Leaderboard,
) -> QueryResult<Vec<Ranked>> {
    let order = match leaderboard {
        Leaderboard::Reported => {
            let reported = r#"
                SELECT author_id AS id, count(*)::int AS count, count(*)::int AS score
                FROM "MessageReport" WHERE guild_id = $1
                GROUP BY author_id ORDER BY count(*) DESC LIMIT 5
            "#;
            return sql_query(reported)
                .bind::<Text, _>(guild_id.to_string())
                .load(connection)
                .await;
        }
        Leaderboard::Accuracy => "score DESC, count DESC",
        Leaderboard::Activity => "count DESC",
    };

    let reporters = format!(
        r#"
            SELECT reporter_id AS id, count(*)::int AS count, round(
                100.0 * count(*) FILTER (WHERE status IN ('Resolved', 'AutoResolved')) / count(*)
            )::int AS score
            FROM "MessageReport"
            CROSS JOIN LATERAL unnest(array_prepend(reported_by, additional_reporters))
                AS reporter_id
            WHERE guild_id = $1
            GROUP BY reporter_id ORDER BY {order} LIMIT 5
        "#
    );

    sql_query(reporters)
        .bind::<Text, _>(guild_id.to_string())
        .load(connection)
        .await
}
