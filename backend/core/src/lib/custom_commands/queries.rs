use std::time::Duration;

use diesel::{
    ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, Queryable, QueryableByName,
    dsl::sql,
    sql_query,
    sql_types::{Array, BigInt, Bool, Nullable, Text},
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::{
    CountedTable, next_ids,
    tables::{
        CustomCommandRunStatus, CustomCommandSessionKind, custom_command_run,
        custom_command_session, custom_command_value,
    },
};
use repaint_text::parse_duration;
use serde_json::Value;
use twilight_model::id::marker::{ChannelMarker, GuildMarker, MessageMarker, UserMarker};

use crate::{
    app::App,
    lib::{
        handling::Failure,
        utils::{ChannelId, GuildId, MessageId, SavedId, UserId},
    },
};

/// What counts as a number among stored values, which are text.
const NUMBER: &str = r"^-?[0-9]+(\.[0-9]+)?$";

/// How a command went.
pub struct NewRun {
    pub guild_id: GuildId,
    pub command: String,
    pub executor_id: UserId,
    pub executor_name: String,
    pub channel_id: ChannelId,
    pub status: CustomCommandRunStatus,
    /// Why it ended early.
    pub message: Option<String>,
    /// The step it ended at.
    pub step_path: Option<String>,
    pub steps: i32,
    pub milliseconds: i32,
}

pub async fn save_run(connection: &mut AsyncPgConnection, run: NewRun) -> QueryResult<()> {
    let guild = run.guild_id.to_string();
    connection
        .transaction(async |connection| {
            let ids = next_ids(connection, &guild, CountedTable::CustomCommandRun, 1).await?;
            diesel::insert_into(custom_command_run::table)
                .values((
                    custom_command_run::id.eq(*ids.start()),
                    custom_command_run::guild_id.eq(&guild),
                    custom_command_run::command_name.eq(&run.command),
                    custom_command_run::executor_id.eq(run.executor_id.to_string()),
                    custom_command_run::executor_name.eq(&run.executor_name),
                    custom_command_run::channel_id.eq(run.channel_id.to_string()),
                    custom_command_run::status.eq(run.status),
                    custom_command_run::message.eq(&run.message),
                    custom_command_run::step_path.eq(&run.step_path),
                    custom_command_run::steps_run.eq(run.steps),
                    custom_command_run::duration_ms.eq(run.milliseconds),
                ))
                .execute(connection)
                .await
                .map(drop)
        })
        .await
}

pub async fn delete_runs(connection: &mut AsyncPgConnection, before: Timestamp) -> QueryResult<()> {
    diesel::delete(custom_command_run::table)
        .filter(custom_command_run::created_at.lt(before))
        .execute(connection)
        .await
        .map(drop)
}

/// A command that goes on later: once a button is pressed, or at a time.
#[derive(Debug, Queryable)]
pub struct Session {
    pub id: String,
    #[diesel(deserialize_as = SavedId<GuildMarker>)]
    pub guild_id: GuildId,
    pub command: String,
    /// What the command looked like then.
    pub hash: String,
    /// The prompt or schedule it's from.
    pub step_path: String,
    pub values: Value,
    #[diesel(deserialize_as = SavedId<UserMarker>)]
    pub executor_id: UserId,
    #[diesel(deserialize_as = SavedId<ChannelMarker>)]
    pub channel_id: ChannelId,
    pub message_id: Option<String>,
    /// The only member who may answer.
    pub allowed_user_id: Option<String>,
    pub pressed_by: Option<Vec<String>>,
    pub due_at: Timestamp,
}

impl Session {
    pub fn message_id(&self) -> Option<MessageId> {
        let id: SavedId<MessageMarker> = SavedId(self.message_id.as_ref()?.parse().ok()?);
        Some(id.0)
    }
}

type SessionColumns = (
    custom_command_session::id,
    custom_command_session::guild_id,
    custom_command_session::command_name,
    custom_command_session::definition_hash,
    custom_command_session::step_path,
    custom_command_session::values,
    custom_command_session::executor_id,
    custom_command_session::channel_id,
    custom_command_session::message_id,
    custom_command_session::allowed_user_id,
    custom_command_session::pressed_by,
    custom_command_session::due_at,
);

const SESSION: SessionColumns = (
    custom_command_session::id,
    custom_command_session::guild_id,
    custom_command_session::command_name,
    custom_command_session::definition_hash,
    custom_command_session::step_path,
    custom_command_session::values,
    custom_command_session::executor_id,
    custom_command_session::channel_id,
    custom_command_session::message_id,
    custom_command_session::allowed_user_id,
    custom_command_session::pressed_by,
    custom_command_session::due_at,
);

pub async fn save_session(
    connection: &mut AsyncPgConnection,
    kind: CustomCommandSessionKind,
    session: &Session,
) -> QueryResult<()> {
    diesel::insert_into(custom_command_session::table)
        .values((
            custom_command_session::id.eq(&session.id),
            custom_command_session::guild_id.eq(session.guild_id.to_string()),
            custom_command_session::command_name.eq(&session.command),
            custom_command_session::definition_hash.eq(&session.hash),
            custom_command_session::kind.eq(kind),
            custom_command_session::step_path.eq(&session.step_path),
            custom_command_session::values.eq(&session.values),
            custom_command_session::executor_id.eq(session.executor_id.to_string()),
            custom_command_session::channel_id.eq(session.channel_id.to_string()),
            custom_command_session::message_id.eq(&session.message_id),
            custom_command_session::allowed_user_id.eq(&session.allowed_user_id),
            custom_command_session::due_at.eq(session.due_at),
        ))
        .execute(connection)
        .await
        .map(drop)
}

/// Gets a prompt that waits for an answer.
pub async fn prompt(connection: &mut AsyncPgConnection, id: &str) -> QueryResult<Option<Session>> {
    custom_command_session::table
        .find(id)
        .filter(custom_command_session::kind.eq(CustomCommandSessionKind::Prompt))
        .select(SESSION)
        .first(connection)
        .await
        .optional()
}

/// Takes a prompt or schedule, so nobody else goes on with it.
pub async fn take_session(
    connection: &mut AsyncPgConnection,
    id: &str,
) -> QueryResult<Option<Session>> {
    diesel::delete(custom_command_session::table.find(id))
        .returning(SESSION)
        .get_result(connection)
        .await
        .optional()
}

/// Notes that a member pressed one of a prompt's buttons, or gets none when they already did or
/// it's too late. The database decides, so two quick presses can't both count.
pub async fn press_once(
    connection: &mut AsyncPgConnection,
    id: &str,
    user_id: UserId,
) -> QueryResult<Option<Session>> {
    let user = user_id.to_string();
    let pressed = sql::<Nullable<Array<Text>>>("array_append(\"pressed_by\", ")
        .bind::<Text, _>(&user)
        .sql(")");
    let is_first = sql::<Bool>("not (")
        .bind::<Text, _>(&user)
        .sql(" = any(\"pressed_by\"))");

    diesel::update(custom_command_session::table.find(id))
        .filter(custom_command_session::due_at.gt(Timestamp::now()))
        .filter(is_first)
        .set(custom_command_session::pressed_by.eq(pressed))
        .returning(SESSION)
        .get_result(connection)
        .await
        .optional()
}

/// Takes the schedules whose time came, the longest overdue first.
pub async fn take_due(connection: &mut AsyncPgConnection, limit: i64) -> QueryResult<Vec<Session>> {
    let due: Vec<String> = custom_command_session::table
        .filter(custom_command_session::kind.eq(CustomCommandSessionKind::Schedule))
        .filter(custom_command_session::due_at.le(Timestamp::now()))
        .order(custom_command_session::due_at)
        .limit(limit)
        .select(custom_command_session::id)
        .load(connection)
        .await?;
    if due.is_empty() {
        return Ok(Vec::new());
    }

    diesel::delete(custom_command_session::table)
        .filter(custom_command_session::id.eq_any(due))
        .returning(SESSION)
        .get_results(connection)
        .await
}

/// Takes the prompts nobody can answer anymore.
pub async fn take_expired(connection: &mut AsyncPgConnection) -> QueryResult<Vec<Session>> {
    diesel::delete(custom_command_session::table)
        .filter(custom_command_session::kind.eq(CustomCommandSessionKind::Prompt))
        .filter(custom_command_session::due_at.le(Timestamp::now()))
        .returning(SESSION)
        .get_results(connection)
        .await
}

pub async fn value(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    scope: &str,
    key: &str,
) -> QueryResult<Option<String>> {
    custom_command_value::table
        .find((guild_id.to_string(), scope, key))
        .select(custom_command_value::value)
        .first(connection)
        .await
        .optional()
}

pub async fn count_values(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
) -> QueryResult<i64> {
    custom_command_value::table
        .filter(custom_command_value::guild_id.eq(guild_id.to_string()))
        .count()
        .get_result(connection)
        .await
}

pub async fn forget_value(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    scope: &str,
    key: &str,
) -> QueryResult<()> {
    diesel::delete(custom_command_value::table.find((guild_id.to_string(), scope, key)))
        .execute(connection)
        .await
        .map(drop)
}

pub async fn set_value(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    scope: &str,
    key: &str,
    value: &str,
) -> QueryResult<()> {
    let changed = (
        custom_command_value::value.eq(value),
        custom_command_value::updated_at.eq(Timestamp::now()),
    );
    diesel::insert_into(custom_command_value::table)
        .values((
            custom_command_value::guild_id.eq(guild_id.to_string()),
            custom_command_value::scope_id.eq(scope),
            custom_command_value::key.eq(key),
            changed,
        ))
        .on_conflict((
            custom_command_value::guild_id,
            custom_command_value::scope_id,
            custom_command_value::key,
        ))
        .do_update()
        .set(changed)
        .execute(connection)
        .await
        .map(drop)
}

/// Adds to a value. The database does it, so that presses at the same time all count.
pub async fn add_to_value(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    scope: &str,
    key: &str,
    amount: &str,
) -> QueryResult<()> {
    sql_query(
        r#"INSERT INTO "CustomCommandValue" AS "known"
            ("guild_id", "scope_id", "key", "value", "updated_at")
        VALUES ($1, $2, $3, $4, now())
        ON CONFLICT ("guild_id", "scope_id", "key") DO UPDATE SET
            "value" = (
                CASE WHEN "known"."value" ~ $5 THEN "known"."value"::numeric ELSE 0 END
                + $4::numeric
            )::text,
            "updated_at" = now()"#,
    )
    .bind::<Text, _>(guild_id.to_string())
    .bind::<Text, _>(scope)
    .bind::<Text, _>(key)
    .bind::<Text, _>(amount)
    .bind::<Text, _>(NUMBER)
    .execute(connection)
    .await
    .map(drop)
}

/// A member's value among everyone's.
#[derive(QueryableByName)]
pub struct Ranked {
    #[diesel(sql_type = Text)]
    pub scope_id: String,
    #[diesel(sql_type = Text)]
    pub value: String,
}

/// Ranks members by a value that's a number.
pub async fn ranked(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    key: &str,
    is_highest: bool,
    limit: i64,
) -> QueryResult<Vec<Ranked>> {
    let order = if is_highest { "DESC" } else { "ASC" };

    // Without the case, PostgreSQL may read text as a number before leaving it out.
    sql_query(format!(
        r#"SELECT "scope_id", "value" FROM "CustomCommandValue"
        WHERE "guild_id" = $1 AND "key" = $2 AND "scope_id" <> 'server' AND "value" ~ $3
        ORDER BY CASE WHEN "value" ~ $3 THEN "value"::numeric END {order}, "updated_at"
        LIMIT $4"#
    ))
    .bind::<Text, _>(guild_id.to_string())
    .bind::<Text, _>(key)
    .bind::<Text, _>(NUMBER)
    .bind::<BigInt, _>(limit)
    .load(connection)
    .await
}

// Keeps how commands went, and how long they have to wait.

/// How long runs are kept.
const KEPT: Duration = Duration::from_secs(14 * 24 * 60 * 60);

pub async fn delete_old_runs(app: &App) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    Ok(delete_runs(&mut connection, Timestamp::now() - KEPT).await?)
}

/// Starts a cooldown.
///
/// # Returns
///
/// When the one that's still running ends, in milliseconds since 1970.
pub async fn claim_cooldown(
    app: &App,
    guild_id: GuildId,
    command: &str,
    subject: &str,
    duration: &str,
) -> Result<Option<i64>, Failure> {
    let Some(duration) = parse_duration(duration) else {
        return Ok(None);
    };

    let failed = |error: redis::RedisError| Failure::Other(format!("Redis failed: {error}"));

    // The TypeScript version uses the same key, so cooldowns outlast changing between them.
    let key = format!("repaint:custom-command-cooldown:{guild_id}:{command}:{subject}");
    let mut redis = app.redis.clone();
    let claimed: Option<String> = redis::cmd("SET")
        .arg(&key)
        .arg("1")
        .arg("PX")
        .arg(duration as i64)
        .arg("NX")
        .query_async(&mut redis)
        .await
        .map_err(failed)?;
    if claimed.is_some() {
        return Ok(None);
    }

    let left: i64 = redis::cmd("PTTL")
        .arg(&key)
        .query_async(&mut redis)
        .await
        .map_err(failed)?;

    Ok(Some(Timestamp::now().as_millisecond() + left.max(0)))
}
