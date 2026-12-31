//! The connection to the messages database, its tables, and the days messages are split by.

use std::time::Duration;

use diesel::{QueryableByName, sql_types};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl, SimpleAsyncConnection};
use tokio::time;

use crate::messages::events::first_id_at;

/// How long connecting may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

const DAY_MS: i64 = 86_400_000;

/// The changes to the tables, in order. Never edit one that has been released.
const MIGRATIONS: [&str; 1] = [include_str!("../../migrations/0001_messages.sql")];

/// Held while changing tables, so two services never do at once. The number itself means nothing.
const MIGRATION_LOCK: i64 = 7_274_101_983_401;

/// Why the messages database couldn't do something. It never holds a message's text.
#[derive(Debug)]
pub struct DatabaseError(pub String);

impl From<diesel::result::Error> for DatabaseError {
    fn from(error: diesel::result::Error) -> Self {
        Self(error.to_string())
    }
}

/// A connection that's opened when it's first needed, and again after a failure.
pub struct Database {
    url: String,
    connection: Option<AsyncPgConnection>,
}

impl Database {
    pub fn new(url: String) -> Self {
        Self {
            url,
            connection: None,
        }
    }

    pub async fn connection(&mut self) -> Result<&mut AsyncPgConnection, DatabaseError> {
        let connection = match self.connection.take() {
            Some(connection) => connection,
            None => connect(&self.url).await?,
        };

        Ok(self.connection.insert(connection))
    }

    /// Forgets the connection after a failure.
    pub fn disconnect(&mut self) {
        self.connection = None;
    }
}

async fn connect(url: &str) -> Result<AsyncPgConnection, DatabaseError> {
    // The driver's own messages are kept out, since one about a wrong URL could hold the password.
    match time::timeout(CONNECT_TIMEOUT, AsyncPgConnection::establish(url)).await {
        Ok(Ok(connection)) => Ok(connection),
        Ok(Err(diesel::ConnectionError::InvalidConnectionUrl(_))) => Err(DatabaseError(
            "MESSAGES_DATABASE_URL isn't valid".to_owned(),
        )),
        Ok(Err(error)) => Err(DatabaseError(format!("couldn't connect: {error}"))),
        Err(_) => Err(DatabaseError("connecting took too long".to_owned())),
    }
}

/// Makes the changes the tables are missing.
///
/// # Errors
///
/// Returns an error when one fails, or a newer version of the relay already changed the tables.
pub async fn migrate(database: &mut Database) -> Result<usize, DatabaseError> {
    #[derive(QueryableByName)]
    struct Version {
        #[diesel(sql_type = sql_types::Integer)]
        version: i32,
    }

    let connection = database.connection().await?;

    connection
        .transaction::<_, DatabaseError, _>(async |connection| {
            diesel::sql_query("SELECT pg_advisory_xact_lock($1)")
                .bind::<sql_types::BigInt, _>(MIGRATION_LOCK)
                .execute(connection)
                .await?;
            connection
                .batch_execute(
                    "CREATE TABLE IF NOT EXISTS migrations (version integer PRIMARY KEY)",
                )
                .await?;
            let Version { version } =
                diesel::sql_query("SELECT coalesce(max(version), 0) AS version FROM migrations")
                    .get_result(connection)
                    .await?;
            let done = usize::try_from(version).unwrap_or(0);
            let missing = MIGRATIONS.get(done..).ok_or_else(|| {
                DatabaseError(format!(
                    "the tables are at version {done}, but this version of the relay only knows {}",
                    MIGRATIONS.len()
                ))
            })?;

            for (index, migration) in missing.iter().enumerate() {
                connection.batch_execute(migration).await?;
                diesel::sql_query("INSERT INTO migrations (version) VALUES ($1)")
                    .bind::<sql_types::Integer, _>((done + index + 1) as i32)
                    .execute(connection)
                    .await?;
            }
            Ok(missing.len())
        })
        .await
}

/// Gets the day a message was sent, counted from the Unix epoch.
pub fn day_of(message_id: i64) -> i64 {
    super::events::created_at(message_id) / DAY_MS
}

/// Gets when a day starts, in milliseconds since the Unix epoch.
pub fn start_of(day: i64) -> i64 {
    day * DAY_MS
}

/// Makes a place for a day's messages, unless there is one.
pub async fn create_day(connection: &mut AsyncPgConnection, day: i64) -> diesel::QueryResult<()> {
    let from = first_id_at(start_of(day));
    let until = first_id_at(start_of(day + 1));

    connection
        .batch_execute(&format!(
            "CREATE TABLE IF NOT EXISTS messages_day_{day}
             PARTITION OF messages FOR VALUES FROM ({from}) TO ({until})"
        ))
        .await
}

/// Finds the days that have a place for their messages.
pub async fn list_days(connection: &mut AsyncPgConnection) -> diesel::QueryResult<Vec<i64>> {
    #[derive(QueryableByName)]
    struct Day {
        #[diesel(sql_type = sql_types::BigInt)]
        day: i64,
    }

    let days: Vec<Day> = diesel::sql_query(
        "SELECT substring(relname FROM 'messages_day_(.*)')::bigint AS day
         FROM pg_inherits JOIN pg_class ON pg_class.oid = inhrelid
         WHERE inhparent = 'messages'::regclass
         ORDER BY day",
    )
    .load(connection)
    .await?;
    Ok(days.into_iter().map(|found| found.day).collect())
}
