use diesel::{
    ExpressionMethods, Insertable, QueryDsl, QueryResult,
    dsl::{exists, not},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::tables::{transcript, transcript_media, transcript_media_reference};

use crate::ids::GuildId;

/// A file that transcripts keep.
#[derive(Insertable)]
#[diesel(table_name = transcript_media)]
pub struct NewMedia {
    pub id: String,
    pub guild_id: String,
    pub r2_key: String,
    pub size: i64,
    pub content_type: Option<String>,
    pub original_size: Option<i64>,
    pub kept_seconds: Option<f64>,
    pub duration_seconds: Option<f64>,
}

/// Which transcripts to delete.
#[derive(Clone, Copy)]
pub enum Which {
    Expired(Timestamp),
    /// One server's oldest, made before a time if there is one.
    Oldest(GuildId, Option<Timestamp>),
}

pub async fn store(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: &str,
    payload: &[u8],
    created_at: Timestamp,
    expires_at: Option<Timestamp>,
) -> QueryResult<()> {
    diesel::insert_into(transcript::table)
        .values((
            transcript::id.eq(id),
            transcript::guild_id.eq(guild_id.to_string()),
            transcript::payload.eq(payload),
            transcript::created_at.eq(created_at),
            transcript::expires_at.eq(expires_at),
            transcript::size.eq(i32::try_from(payload.len()).unwrap_or(i32::MAX)),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Notes which files a transcript shows.
pub async fn refer(
    connection: &mut AsyncPgConnection,
    transcript_id: &str,
    media: &[String],
) -> QueryResult<()> {
    if media.is_empty() {
        return Ok(());
    }
    let rows: Vec<_> = media
        .iter()
        .map(|id| {
            (
                transcript_media_reference::transcript_id.eq(transcript_id),
                transcript_media_reference::media_id.eq(id),
            )
        })
        .collect();
    diesel::insert_into(transcript_media_reference::table)
        .values(rows)
        .on_conflict_do_nothing()
        .execute(connection)
        .await
        .map(drop)
}

/// Finds which of these files are already kept.
pub async fn existing_media(
    connection: &mut AsyncPgConnection,
    ids: &[String],
) -> QueryResult<Vec<String>> {
    transcript_media::table
        .filter(transcript_media::id.eq_any(ids))
        .select(transcript_media::id)
        .load(connection)
        .await
}

/// Saves files.
///
/// # Returns
///
/// The size of those that weren't there yet.
pub async fn store_media(
    connection: &mut AsyncPgConnection,
    media: &[NewMedia],
) -> QueryResult<i64> {
    let sizes: Vec<i64> = diesel::insert_into(transcript_media::table)
        .values(media)
        .on_conflict(transcript_media::id)
        .do_nothing()
        .returning(transcript_media::size)
        .get_results(connection)
        .await?;
    Ok(sizes.into_iter().sum())
}

/// Deletes transcripts.
///
/// # Returns
///
/// The server and size of each.
pub async fn delete(
    connection: &mut AsyncPgConnection,
    which: Which,
    limit: i64,
) -> QueryResult<Vec<(String, i32)>> {
    let mut found = transcript::table
        .select(transcript::id)
        .limit(limit)
        .into_boxed();
    found = match which {
        Which::Expired(now) => found.filter(transcript::expires_at.le(now)),
        Which::Oldest(guild_id, cutoff) => {
            let own = found
                .filter(transcript::guild_id.eq(guild_id.to_string()))
                .order(transcript::created_at.asc());
            match cutoff {
                Some(cutoff) => own.filter(transcript::created_at.le(cutoff)),
                None => own,
            }
        }
    };
    let ids: Vec<String> = found.load(connection).await?;
    diesel::delete(transcript::table)
        .filter(transcript::id.eq_any(ids))
        .returning((transcript::guild_id, transcript::size))
        .get_results(connection)
        .await
}

/// Finds files that no transcript shows, as their IDs and keys.
pub async fn unused_media(
    connection: &mut AsyncPgConnection,
    created_before: Timestamp,
    limit: i64,
) -> QueryResult<Vec<(String, String)>> {
    let references = transcript_media_reference::table
        .filter(transcript_media_reference::media_id.eq(transcript_media::id));
    transcript_media::table
        .filter(transcript_media::created_at.le(created_before))
        .filter(not(exists(references)))
        .select((transcript_media::id, transcript_media::r2_key))
        .limit(limit)
        .load(connection)
        .await
}

/// Finds a server's oldest files, as their IDs and keys.
pub async fn oldest_media(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    created_before: Option<Timestamp>,
    limit: i64,
) -> QueryResult<Vec<(String, String)>> {
    let mut oldest = transcript_media::table
        .filter(transcript_media::guild_id.eq(guild_id.to_string()))
        .select((transcript_media::id, transcript_media::r2_key))
        .order(transcript_media::created_at.asc())
        .limit(limit)
        .into_boxed();
    if let Some(cutoff) = created_before {
        oldest = oldest.filter(transcript_media::created_at.le(cutoff));
    }
    oldest.load(connection).await
}

/// Deletes files.
///
/// # Returns
///
/// The server and size of each.
pub async fn delete_media(
    connection: &mut AsyncPgConnection,
    ids: &[String],
) -> QueryResult<Vec<(String, i64)>> {
    diesel::delete(transcript_media::table)
        .filter(transcript_media::id.eq_any(ids))
        .returning((transcript_media::guild_id, transcript_media::size))
        .get_results(connection)
        .await
}
