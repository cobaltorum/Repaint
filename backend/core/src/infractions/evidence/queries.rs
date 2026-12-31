use diesel::{
    ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, Queryable,
    dsl::sql,
    sql_types::{Array, Bool, Nullable, Text},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::{
    CountedTable, next_id, next_ids,
    tables::{EvidenceKind, evidence_message, infraction_evidence},
};
use twilight_model::id::{
    Id,
    marker::{ChannelMarker, GuildMarker, MessageMarker},
};

use super::{Evidence, NewEvidence};
use crate::{
    ids::{ChannelId, GuildId, MessageId, UserId},
    sql::SavedId,
};

/// A message that holds an infraction's files.
#[derive(Clone, Debug, Queryable)]
pub struct FilesMessage {
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    #[diesel(deserialize_as = SavedId<MessageMarker>)]
    pub message_id: MessageId,
    #[diesel(deserialize_as = SavedId<ChannelMarker>)]
    pub channel_id: ChannelId,
    pub webhook_id: String,
    pub infraction_id: i32,
    pub attachment_ids: Option<Vec<String>>,
    /// Whether its files have to go, whatever the server's settings say.
    pub erase: bool,
    /// How often deleting its files failed.
    pub attempts: i32,
    pub retry_at: Timestamp,
    pub created_at: Timestamp,
}

pub async fn list(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    infraction_id: i32,
) -> QueryResult<Vec<Evidence>> {
    infraction_evidence::table
        .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
        .filter(infraction_evidence::infraction_id.eq(infraction_id))
        .order((
            infraction_evidence::created_at.asc(),
            infraction_evidence::id.asc(),
        ))
        .load(connection)
        .await
}

pub async fn store(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    infraction_id: i32,
    author_id: UserId,
    items: &[NewEvidence],
) -> QueryResult<Vec<Evidence>> {
    let guild_id = guild_id.to_string();
    let count = i32::try_from(items.len()).unwrap_or(i32::MAX);
    let table = CountedTable::InfractionEvidence;
    // They count up in the given order, which lists fall back to.
    let ids = next_ids(connection, &guild_id, table, count).await?;
    let now = Timestamp::now();
    let rows: Vec<_> = ids
        .zip(items)
        .map(|(id, item)| {
            (
                infraction_evidence::id.eq(id),
                infraction_evidence::guild_id.eq(&guild_id),
                infraction_evidence::infraction_id.eq(infraction_id),
                infraction_evidence::author_id.eq(author_id.to_string()),
                infraction_evidence::kind.eq(item.kind),
                infraction_evidence::content.eq(&item.content),
                infraction_evidence::created_at.eq(now),
            )
        })
        .collect();
    diesel::insert_into(infraction_evidence::table)
        .values(rows)
        .returning(infraction_evidence::all_columns)
        .get_results(connection)
        .await
}

pub async fn delete(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    ids: &[i32],
) -> QueryResult<Vec<Evidence>> {
    diesel::delete(infraction_evidence::table)
        .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
        .filter(infraction_evidence::id.eq_any(ids))
        .returning(infraction_evidence::all_columns)
        .get_results(connection)
        .await
}

/// Gets the evidence whose files are on some messages.
pub async fn ids_on(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    messages: &[MessageId],
) -> QueryResult<Vec<i32>> {
    let messages: Vec<_> = messages.iter().map(ToString::to_string).collect();
    infraction_evidence::table
        .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
        .filter(infraction_evidence::message_id.eq_any(messages))
        .select(infraction_evidence::id)
        .load(connection)
        .await
}

/// Gets the files on a message that still back something.
pub async fn files_in_use(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    message_id: MessageId,
) -> QueryResult<Vec<String>> {
    let files: Vec<Option<Vec<String>>> = infraction_evidence::table
        .filter(infraction_evidence::guild_id.eq(guild_id.to_string()))
        .filter(infraction_evidence::message_id.eq(message_id.to_string()))
        .select(infraction_evidence::attachment_ids)
        .load(connection)
        .await?;
    Ok(files.into_iter().flatten().flatten().collect())
}

pub async fn message(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    message_id: MessageId,
) -> QueryResult<Option<FilesMessage>> {
    evidence_message::table
        .filter(evidence_message::guild_id.eq(guild_id.to_string()))
        .filter(evidence_message::message_id.eq(message_id.to_string()))
        .first(connection)
        .await
        .optional()
}

/// Gets the last message that files of an infraction were posted with.
pub async fn latest_message(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    infraction_id: i32,
) -> QueryResult<Option<FilesMessage>> {
    evidence_message::table
        .filter(evidence_message::guild_id.eq(guild_id.to_string()))
        .filter(evidence_message::infraction_id.eq(infraction_id))
        .order(evidence_message::created_at.desc())
        .first(connection)
        .await
        .optional()
}

pub async fn messages_of(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    infraction_ids: &[i32],
) -> QueryResult<Vec<FilesMessage>> {
    evidence_message::table
        .filter(evidence_message::guild_id.eq(guild_id.to_string()))
        .filter(evidence_message::infraction_id.eq_any(infraction_ids))
        .load(connection)
        .await
}

/// Gets messages with files that nothing needs anymore and that are due to be tried.
pub async fn unsettled(
    connection: &mut AsyncPgConnection,
    guild_ids: &[String],
    limit: i64,
) -> QueryResult<Vec<FilesMessage>> {
    // shortcut: compares every message of these servers, mark them when their evidence is
    // deleted once that's slow.
    let has_unused = sql::<Bool>(
        r#"cardinality("EvidenceMessage".attachment_ids) <> (
            SELECT COALESCE(SUM(cardinality(evidence.attachment_ids)), 0)
            FROM "InfractionEvidence" AS evidence
            WHERE evidence.guild_id = "EvidenceMessage".guild_id
                AND evidence.message_id = "EvidenceMessage".message_id
        )"#,
    );
    evidence_message::table
        .filter(evidence_message::guild_id.eq_any(guild_ids))
        .filter(evidence_message::retry_at.le(Timestamp::now()))
        .filter(has_unused)
        .order(evidence_message::retry_at.asc())
        .limit(limit)
        .load(connection)
        .await
}

/// Remembers which files a message holds, besides those it's known to.
pub async fn remember_message(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    infraction_id: i32,
    (channel_id, message_id): (ChannelId, MessageId),
    webhook_id: String,
    added: &[String],
) -> QueryResult<()> {
    diesel::insert_into(evidence_message::table)
        .values((
            evidence_message::guild_id.eq(guild_id.to_string()),
            evidence_message::message_id.eq(message_id.to_string()),
            evidence_message::channel_id.eq(channel_id.to_string()),
            evidence_message::webhook_id.eq(webhook_id),
            evidence_message::infraction_id.eq(infraction_id),
            evidence_message::attachment_ids.eq(added),
        ))
        .on_conflict((evidence_message::guild_id, evidence_message::message_id))
        .do_update()
        .set(
            evidence_message::attachment_ids.eq(sql::<Nullable<Array<Text>>>(
                r#""EvidenceMessage".attachment_ids || excluded.attachment_ids"#,
            )),
        )
        .execute(connection)
        .await
        .map(drop)
}

/// Saves the evidence that some files are.
pub async fn store_files(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    infraction_id: i32,
    author_id: UserId,
    (channel_id, message_id): (ChannelId, MessageId),
    files: &[String],
) -> QueryResult<Evidence> {
    let server = guild_id.to_string();
    let content = format!("https://discord.com/channels/{server}/{channel_id}/{message_id}");
    let id = next_id(connection, &server, CountedTable::InfractionEvidence).await?;
    diesel::insert_into(infraction_evidence::table)
        .values((
            infraction_evidence::id.eq(id),
            infraction_evidence::guild_id.eq(server),
            infraction_evidence::infraction_id.eq(infraction_id),
            infraction_evidence::author_id.eq(author_id.to_string()),
            infraction_evidence::kind.eq(EvidenceKind::Media),
            infraction_evidence::content.eq(content),
            infraction_evidence::message_id.eq(message_id.to_string()),
            infraction_evidence::attachment_ids.eq(files),
        ))
        .returning(infraction_evidence::all_columns)
        .get_result(connection)
        .await
}

/// Remembers which files are left on a message, or forgets it when none are.
pub async fn keep_files(
    connection: &mut AsyncPgConnection,
    message: &FilesMessage,
    kept: &[String],
) -> QueryResult<()> {
    let guild_id = message.guild_id.to_string();
    let message_id = message.message_id.to_string();
    let key = (guild_id, message_id);
    if kept.is_empty() {
        diesel::delete(evidence_message::table.find(key))
            .execute(connection)
            .await?;
    } else {
        diesel::update(evidence_message::table.find(key))
            .set((
                evidence_message::attachment_ids.eq(kept),
                evidence_message::erase.eq(false),
                evidence_message::attempts.eq(0),
            ))
            .execute(connection)
            .await?;
    }
    Ok(())
}

pub async fn postpone(
    connection: &mut AsyncPgConnection,
    message: &FilesMessage,
    attempts: i32,
    at: Timestamp,
) -> QueryResult<()> {
    let key = (message.guild_id.to_string(), message.message_id.to_string());
    diesel::update(evidence_message::table.find(key))
        .set((
            evidence_message::attempts.eq(attempts),
            evidence_message::retry_at.eq(at),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Compares a saved webhook with one from the settings.
pub fn is_from<Kind>(message: &FilesMessage, webhook: Id<Kind>) -> bool {
    message.webhook_id == webhook.to_string()
}
