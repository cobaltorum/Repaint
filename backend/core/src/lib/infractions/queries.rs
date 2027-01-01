use diesel::{
    BoolExpressionMethods, ExpressionMethods, Insertable, OptionalExtension, QueryDsl, QueryResult,
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::{
    CountedTable, Database, Error, next_id,
    tables::{InfractionAction, InfractionFlag, infraction, infraction_removal_job, threshold_run},
};
use serde_json::Value;

use super::Infraction;
use crate::lib::utils::{GuildId, SavedId, UserId};

/// An infraction that's about to be saved.
#[derive(Clone, Debug)]
pub struct NewInfraction<'a> {
    pub guild_id: GuildId,
    pub target_id: UserId,
    pub executor_id: UserId,
    /// None for now.
    pub created_at: Option<Timestamp>,
    pub action: InfractionAction,
    pub reason: Option<&'a str>,
    pub expires_at: Option<Timestamp>,
    pub flag: Option<InfractionFlag>,
    pub threshold_key: Option<&'a str>,
    pub threshold_basis: Option<Value>,
    /// The entry of Discord's audit log it was read from.
    pub audit_log_id: Option<String>,
}

#[derive(Insertable)]
#[diesel(table_name = infraction)]
struct Row<'a> {
    id: i32,
    guild_id: String,
    target_id: String,
    executor_id: String,
    /// None is left to the database.
    created_at: Option<Timestamp>,
    action: InfractionAction,
    reason: Option<&'a str>,
    expires_at: Option<Timestamp>,
    flag: Option<InfractionFlag>,
    threshold_key: Option<&'a str>,
    threshold_basis: Option<Value>,
    audit_log_id: Option<String>,
}

/// Which infractions come first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Order {
    Latest,
    Oldest,
}

/// Saves an infraction. None means that its audit log entry was read before.
///
/// A mute that ends also gets a job that notes its end.
pub async fn store(
    database: &Database,
    new: NewInfraction<'_>,
) -> Result<Option<Infraction>, Error> {
    let mut connection = database.get().await?;
    let stored = connection
        .transaction(async |connection| store_in(connection, new).await)
        .await?;
    Ok(stored)
}

/// Saves an infraction in a transaction that's under way.
pub async fn store_in(
    connection: &mut AsyncPgConnection,
    new: NewInfraction<'_>,
) -> QueryResult<Option<Infraction>> {
    let guild_id = new.guild_id.to_string();
    let row = Row {
        // An entry that was read before skips its ID, which only leaves a gap.
        id: next_id(connection, &guild_id, CountedTable::Infraction).await?,
        guild_id,
        target_id: new.target_id.to_string(),
        executor_id: new.executor_id.to_string(),
        created_at: new.created_at,
        action: new.action,
        reason: new.reason,
        expires_at: new.expires_at,
        flag: new.flag,
        threshold_key: new.threshold_key,
        threshold_basis: new.threshold_basis,
        audit_log_id: new.audit_log_id,
    };

    let stored: Option<Infraction> = diesel::insert_into(infraction::table)
        .values(row)
        .on_conflict(infraction::audit_log_id)
        .do_nothing()
        .returning(infraction::all_columns)
        .get_result(connection)
        .await
        .optional()?;

    if let Some(stored) = &stored
        && stored.action == InfractionAction::Mute
        && let Some(ends) = stored.expires_at
    {
        schedule_removal(connection, stored, ends).await?;
    }

    Ok(stored)
}

/// Schedules the end of a mute or ban, or moves it when it was scheduled before.
pub async fn schedule_removal(
    connection: &mut AsyncPgConnection,
    infraction: &Infraction,
    at: Timestamp,
) -> QueryResult<()> {
    use infraction_removal_job as job;

    let guild_id = infraction.guild_id.to_string();
    let id = next_id(connection, &guild_id, CountedTable::InfractionRemovalJob).await?;

    diesel::insert_into(job::table)
        .values((
            job::id.eq(id),
            job::guild_id.eq(guild_id),
            job::target_id.eq(infraction.target_id.to_string()),
            job::expires_at.eq(at),
            job::infraction_id.eq(infraction.id),
            job::infraction_action.eq(infraction.action),
        ))
        .on_conflict((job::guild_id, job::infraction_id))
        .do_update()
        .set(job::expires_at.eq(at))
        .execute(connection)
        .await
        .map(drop)
}

/// Forgets when a member's mutes or bans end.
pub async fn delete_removals(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
    action: InfractionAction,
) -> QueryResult<usize> {
    use infraction_removal_job as job;

    diesel::delete(job::table)
        .filter(job::guild_id.eq(guild_id.to_string()))
        .filter(job::target_id.eq(target_id.to_string()))
        .filter(job::infraction_action.eq(action))
        .execute(connection)
        .await
}

pub async fn find(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: i32,
) -> QueryResult<Option<Infraction>> {
    infraction::table
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::id.eq(id))
        .first(connection)
        .await
        .optional()
}

/// Gets the last infraction someone gave.
pub async fn latest_by(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    executor_id: UserId,
) -> QueryResult<Option<Infraction>> {
    infraction::table
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::executor_id.eq(executor_id.to_string()))
        .order((infraction::created_at.desc(), infraction::id.desc()))
        .first(connection)
        .await
        .optional()
}

/// Whether nothing newer replaced or ended a mute or ban.
pub async fn is_current(
    connection: &mut AsyncPgConnection,
    infraction: &Infraction,
) -> QueryResult<bool> {
    let end = match infraction.action {
        InfractionAction::Mute => InfractionAction::Unmute,
        InfractionAction::Ban => InfractionAction::Unban,
        _ => return Ok(false),
    };
    let latest: Option<i32> = infraction::table
        .filter(infraction::guild_id.eq(infraction.guild_id.to_string()))
        .filter(infraction::target_id.eq(infraction.target_id.to_string()))
        .filter(infraction::action.eq_any([infraction.action, end]))
        .order((infraction::created_at.desc(), infraction::id.desc()))
        .select(infraction::id)
        .first(connection)
        .await
        .optional()?;

    Ok(latest == Some(infraction.id))
}

pub async fn set_reason(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: i32,
    reason: &str,
) -> QueryResult<Option<Infraction>> {
    diesel::update(infraction::table)
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::id.eq(id))
        .set(infraction::reason.eq(reason))
        .returning(infraction::all_columns)
        .get_result(connection)
        .await
        .optional()
}

/// Changes when an infraction ends, and the job that ends it.
pub async fn set_expiration(
    connection: &mut AsyncPgConnection,
    infraction: &Infraction,
    expires_at: Option<Timestamp>,
) -> QueryResult<Infraction> {
    use infraction_removal_job as job;

    let guild_id = infraction.guild_id.to_string();
    connection
        .transaction(async |connection| {
            let updated: Infraction = diesel::update(infraction::table)
                .filter(infraction::guild_id.eq(&guild_id))
                .filter(infraction::id.eq(infraction.id))
                .set(infraction::expires_at.eq(expires_at))
                .returning(infraction::all_columns)
                .get_result(connection)
                .await?;
            if !matches!(
                updated.action,
                InfractionAction::Ban | InfractionAction::Mute
            ) {
                return Ok(updated);
            }

            match expires_at {
                Some(at) => schedule_removal(connection, &updated, at).await?,
                None => {
                    diesel::delete(job::table)
                        .filter(job::guild_id.eq(&guild_id))
                        .filter(job::infraction_id.eq(infraction.id))
                        .execute(connection)
                        .await?;
                }
            }

            Ok(updated)
        })
        .await
}

pub async fn count_of(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
) -> QueryResult<i64> {
    infraction::table
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::target_id.eq(target_id.to_string()))
        .count()
        .get_result(connection)
        .await
}

/// Gets a member's infractions.
pub async fn list_of(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
    order: Order,
    limit: Option<i64>,
) -> QueryResult<Vec<Infraction>> {
    let mut found = infraction::table
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::target_id.eq(target_id.to_string()))
        .into_boxed();
    found = match order {
        Order::Latest => found.order((infraction::created_at.desc(), infraction::id.desc())),
        Order::Oldest => found.order((infraction::created_at.asc(), infraction::id.asc())),
    };

    if let Some(limit) = limit {
        found = found.limit(limit);
    }

    found.load(connection).await
}

/// Gets someone's latest infractions, of every kind when no actions are given.
pub async fn latest_of(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    target_id: UserId,
    actions: &[InfractionAction],
    includes_ended: bool,
    limit: i64,
) -> QueryResult<Vec<Infraction>> {
    let mut found = infraction::table
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::target_id.eq(target_id.to_string()))
        .order((infraction::created_at.desc(), infraction::id.desc()))
        .limit(limit)
        .into_boxed();

    if !actions.is_empty() {
        found = found.filter(infraction::action.eq_any(actions));
    }

    if !includes_ended {
        let ends_later = infraction::expires_at.gt(Timestamp::now());
        found = found.filter(infraction::expires_at.is_null().or(ends_later));
    }

    found.load(connection).await
}

/// Which infractions a list shows.
#[derive(Clone, Copy)]
pub struct Listed {
    pub guild_id: GuildId,
    pub target_id: UserId,
    pub action: Option<InfractionAction>,
    /// The flag they have, where none inside means those a moderator gave.
    pub flag: Option<Option<InfractionFlag>>,
    pub executor_id: Option<UserId>,
}

fn listed(listed: Listed) -> infraction::BoxedQuery<'static, diesel::pg::Pg> {
    let mut found = infraction::table
        .filter(infraction::guild_id.eq(listed.guild_id.to_string()))
        .filter(infraction::target_id.eq(listed.target_id.to_string()))
        .into_boxed();
    if let Some(action) = listed.action {
        found = found.filter(infraction::action.eq(action));
    }

    match listed.flag {
        Some(Some(flag)) => found = found.filter(infraction::flag.eq(flag)),
        Some(None) => found = found.filter(infraction::flag.is_null()),
        None => {}
    }

    if let Some(executor_id) = listed.executor_id {
        found = found.filter(infraction::executor_id.eq(executor_id.to_string()));
    }

    found
}

pub async fn count_listed(connection: &mut AsyncPgConnection, which: Listed) -> QueryResult<i64> {
    listed(which).count().get_result(connection).await
}

/// Gets part of a list, newest first.
pub async fn list_listed(
    connection: &mut AsyncPgConnection,
    which: Listed,
    skipped: i64,
    limit: i64,
) -> QueryResult<Vec<Infraction>> {
    listed(which)
        .order((infraction::created_at.desc(), infraction::id.desc()))
        .offset(skipped)
        .limit(limit)
        .load(connection)
        .await
}

pub async fn delete(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    ids: &[i32],
) -> QueryResult<Vec<Infraction>> {
    diesel::delete(infraction::table)
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::id.eq_any(ids))
        .returning(infraction::all_columns)
        .get_results(connection)
        .await
}

/// Remembers where an infraction was logged.
pub async fn set_log(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    id: i32,
    url: &str,
    copies: &[String],
) -> QueryResult<()> {
    diesel::update(infraction::table)
        .filter(infraction::guild_id.eq(guild_id.to_string()))
        .filter(infraction::id.eq(id))
        .set((
            infraction::log_message_url.eq(url),
            infraction::log_copy_urls.eq(copies),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Gets the newest infractions that count toward the same thresholds as one, with it.
pub async fn counted_with(
    connection: &mut AsyncPgConnection,
    infraction: &Infraction,
    since: Option<Timestamp>,
    limit: i64,
) -> QueryResult<Vec<(i32, Timestamp)>> {
    let mut found = infraction::table
        .filter(infraction::guild_id.eq(infraction.guild_id.to_string()))
        .filter(infraction::target_id.eq(infraction.target_id.to_string()))
        .filter(infraction::action.eq(infraction.action))
        .filter(infraction::created_at.le(infraction.created_at))
        .order(infraction::created_at.desc())
        .limit(limit)
        .select((infraction::id, infraction::created_at))
        .into_boxed();

    found = if infraction.flag == Some(InfractionFlag::Automatic) {
        found.filter(infraction::flag.eq(InfractionFlag::Automatic))
    } else {
        // Diesel's or only takes conditions that can't be null together with ones that can.
        let quick = infraction::flag.eq(InfractionFlag::Quick);
        found.filter(infraction::flag.is_null().or(quick))
    };

    if let Some(since) = since {
        found = found.filter(infraction::created_at.ge(since));
    }

    found.load(connection).await
}

/// Whether a threshold already ran for a member.
pub async fn has_run(
    connection: &mut AsyncPgConnection,
    infraction: &Infraction,
    threshold_id: &str,
    since: Option<Timestamp>,
) -> QueryResult<bool> {
    let mut found = threshold_run::table
        .filter(threshold_run::guild_id.eq(infraction.guild_id.to_string()))
        .filter(threshold_run::target_id.eq(infraction.target_id.to_string()))
        .filter(threshold_run::threshold_id.eq(threshold_id.to_owned()))
        .filter(threshold_run::created_at.le(infraction.created_at))
        .select(threshold_run::id)
        .into_boxed();

    if let Some(since) = since {
        found = found.filter(threshold_run::created_at.ge(since));
    }

    let run: Option<i32> = found.first(connection).await.optional()?;

    Ok(run.is_some())
}

pub async fn record_run(
    connection: &mut AsyncPgConnection,
    infraction: &Infraction,
    threshold_id: &str,
) -> QueryResult<()> {
    diesel::insert_into(threshold_run::table)
        .values((
            threshold_run::guild_id.eq(infraction.guild_id.to_string()),
            threshold_run::target_id.eq(infraction.target_id.to_string()),
            threshold_run::threshold_id.eq(threshold_id),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// The end of a mute or ban that's due.
#[expect(dead_code, reason = "whole rows are read")]
#[derive(Clone, Debug, diesel::Queryable)]
pub struct Removal {
    pub id: i32,
    #[diesel(deserialize_as = SavedId<twilight_model::id::marker::GuildMarker>)]
    pub guild_id: GuildId,
    #[diesel(deserialize_as = SavedId<twilight_model::id::marker::UserMarker>)]
    pub target_id: UserId,
    pub expires_at: Timestamp,
    pub infraction_id: i32,
    pub action: InfractionAction,
}

/// Gets the ends that are due in some servers, oldest first.
pub async fn due_removals(
    connection: &mut AsyncPgConnection,
    guild_ids: &[String],
    limit: i64,
) -> QueryResult<Vec<Removal>> {
    use infraction_removal_job as job;

    // Only those that can be handled are read, so the others can't fill the page and stall it.
    job::table
        .filter(job::expires_at.le(Timestamp::now()))
        .filter(job::infraction_action.eq_any([InfractionAction::Ban, InfractionAction::Mute]))
        .filter(job::guild_id.eq_any(guild_ids))
        .order(job::expires_at.asc())
        .limit(limit)
        .load(connection)
        .await
}

/// Takes a job, or finds that another copy of Repaint did.
pub async fn take_removal(
    connection: &mut AsyncPgConnection,
    removal: &Removal,
) -> QueryResult<bool> {
    use infraction_removal_job as job;

    let deleted = diesel::delete(job::table)
        .filter(job::guild_id.eq(removal.guild_id.to_string()))
        .filter(job::id.eq(removal.id))
        .execute(connection)
        .await?;
    Ok(deleted > 0)
}

pub async fn delay_removal(
    connection: &mut AsyncPgConnection,
    removal: &Removal,
    at: Timestamp,
) -> QueryResult<()> {
    use infraction_removal_job as job;

    diesel::update(job::table)
        .filter(job::guild_id.eq(removal.guild_id.to_string()))
        .filter(job::id.eq(removal.id))
        .set(job::expires_at.eq(at))
        .execute(connection)
        .await
        .map(drop)
}
