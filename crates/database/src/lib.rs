//! The main database: its tables, connections, and migrations.
//!
//! Prisma owns the schema, in `packages/database`. The tables here are generated from it.

#[rustfmt::skip]
pub mod tables;
#[cfg(test)]
mod tests;

use std::{convert::Infallible, sync::Arc, time::Duration};

use diesel::{
    ConnectionError, ConnectionResult, ExpressionMethods, QueryableByName,
    sql_types::{Bool, Text},
    upsert::excluded,
};
use diesel_async::{
    AsyncConnection, AsyncPgConnection, RunQueryDsl, SimpleAsyncConnection,
    pooled_connection::{
        AsyncDieselConnectionManager, ManagerConfig,
        deadpool::{Object, Pool, PoolError},
    },
};
use futures_util::StreamExt;
use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};
use rustls::{ClientConfig, RootCertStore, crypto::aws_lc_rs};
use sha2::{Digest, Sha256};
use tokio::time;
use tokio_postgres::{NoTls, config::SslMode};
use tokio_postgres_rustls::MakeRustlsConnect;
use url::Url;

use tables::id_counter;

// Connections to PostgreSQL.

/// The most connections open at once.
const MAX_CONNECTIONS: usize = 10;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// A connection that goes back to the others once it's dropped.
pub type Connection = Object<AsyncPgConnection>;

/// Why something in the database didn't work.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the database can't be reached: {0}")]
    Unreachable(#[from] PoolError),
    #[error(transparent)]
    Query(#[from] diesel::result::Error),
}

/// The main database.
#[derive(Clone)]
pub struct Database {
    pool: Pool<AsyncPgConnection>,
}

impl Database {
    /// Prepares connections, which open when they're first needed.
    ///
    /// # Errors
    ///
    /// Returns an error when the address isn't one.
    pub fn new(address: &str) -> Result<Self, String> {
        let target = Arc::new(Target::parse(address)?);
        let mut config = ManagerConfig::default();
        config.custom_setup = Box::new(move |_| {
            let target = Arc::clone(&target);
            Box::pin(async move { target.connect().await })
        });

        let manager = AsyncDieselConnectionManager::new_with_config(address, config);
        let pool = Pool::builder(manager)
            .max_size(MAX_CONNECTIONS)
            .build()
            .map_err(|error| error.to_string())?;

        Ok(Self { pool })
    }

    /// Gets a connection, waiting for one when all are in use.
    ///
    /// # Errors
    ///
    /// Returns an error when the database can't be reached.
    pub async fn get(&self) -> Result<Connection, Error> {
        Ok(self.pool.get().await?)
    }
}

/// Where the database is, and whether to connect to it with TLS.
pub struct Target {
    pub(crate) config: tokio_postgres::Config,
    pub(crate) tls: Option<MakeRustlsConnect>,
}

impl Target {
    /// Reads an address such as `postgresql://user:password@host/repaint`. With any `sslmode`
    /// but `disable`, the server's certificate has to be valid.
    pub fn parse(address: &str) -> Result<Self, String> {
        // None of these may quote the address, since it holds the password.
        let mut url = Url::parse(address).map_err(|_| "DATABASE_URL isn't a valid address.")?;
        let mut wants_tls = false;
        let mut options = Vec::new();
        for (name, value) in url.query_pairs() {
            match &*name {
                "sslmode" => wants_tls = value != "disable",
                // Only Prisma knows these.
                "schema" | "connection_limit" | "pool_timeout" | "uselibpqcompat" => {}
                _ => options.push((name.into_owned(), value.into_owned())),
            }
        }

        url.set_query(None);

        if !options.is_empty() {
            url.query_pairs_mut().extend_pairs(options);
        }

        let mut config: tokio_postgres::Config = url
            .as_str()
            .parse()
            .map_err(|_| "DATABASE_URL isn't a valid address.")?;
        config
            .application_name("repaint")
            .connect_timeout(CONNECT_TIMEOUT)
            .ssl_mode(if wants_tls {
                SslMode::Require
            } else {
                SslMode::Disable
            });

        let tls = if wants_tls { Some(tls()?) } else { None };

        Ok(Self { config, tls })
    }

    /// Opens a connection.
    pub async fn connect(&self) -> ConnectionResult<AsyncPgConnection> {
        let failed = |error: tokio_postgres::Error| {
            // The reason is in the source; the error itself only says which part failed.
            let reason = std::error::Error::source(&error).map(ToString::to_string);
            ConnectionError::BadConnection(reason.unwrap_or_else(|| error.to_string()))
        };

        match &self.tls {
            Some(tls) => {
                let (client, connection) =
                    self.config.connect(tls.clone()).await.map_err(failed)?;
                AsyncPgConnection::try_from_client_and_connection(client, connection).await
            }
            None => {
                let (client, connection) = self.config.connect(NoTls).await.map_err(failed)?;
                AsyncPgConnection::try_from_client_and_connection(client, connection).await
            }
        }
    }
}

fn tls() -> Result<MakeRustlsConnect, String> {
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let config = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();

    Ok(MakeRustlsConnect::new(config))
}

// Brings the database's schema up to date, the way `prisma migrate deploy` does. It takes the
// same lock and keeps the same record, so Prisma and the TypeScript version see one history.

/// Each migration's name and SQL, oldest first.
const MIGRATIONS: &[(&str, &str)] = &include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

/// The advisory lock that Prisma takes.
const LOCK: &str = "SELECT pg_advisory_lock(72707369)";

/// Prisma's record of what was applied.
const RECORD: &str = r#"
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    id                  VARCHAR(36) PRIMARY KEY NOT NULL,
    checksum            VARCHAR(64) NOT NULL,
    finished_at         TIMESTAMPTZ,
    migration_name      VARCHAR(255) NOT NULL,
    logs                TEXT,
    rolled_back_at      TIMESTAMPTZ,
    started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_steps_count INTEGER NOT NULL DEFAULT 0
)"#;

diesel::table! {
    #[sql_name = "_prisma_migrations"]
    prisma_migrations (id) {
        id -> Text,
        checksum -> Text,
        finished_at -> Nullable<Timestamptz>,
        migration_name -> Text,
        rolled_back_at -> Nullable<Timestamptz>,
        applied_steps_count -> Integer,
    }
}

#[derive(QueryableByName)]
struct Found {
    #[diesel(sql_type = Bool)]
    found: bool,
}

#[derive(QueryableByName)]
struct Applied {
    #[diesel(sql_type = Text)]
    migration_name: String,
    #[diesel(sql_type = Bool)]
    is_finished: bool,
}

/// Applies the migrations that are missing.
///
/// # Returns
///
/// How many that were.
///
/// # Errors
///
/// Returns an error when one fails, which leaves the database as it was before that one, or when
/// it isn't a database that Prisma manages.
pub async fn migrate(address: &str) -> Result<usize, String> {
    let mut connection = Target::parse(address)?
        .connect()
        .await
        .map_err(|error| format!("The database can't be reached: {error}."))?;

    // The connection isn't used for anything else, so closing it gives the lock back.
    apply(&mut connection)
        .await
        .map_err(|error| format!("The database couldn't be brought up to date: {error}"))
}

async fn apply(connection: &mut AsyncPgConnection) -> Result<usize, String> {
    let failed = |error: diesel::result::Error| error.to_string();
    connection.batch_execute(LOCK).await.map_err(failed)?;

    let foreign: Found = diesel::sql_query(
        "SELECT to_regclass('\"_prisma_migrations\"') IS NULL AND EXISTS (
            SELECT FROM pg_tables WHERE schemaname = current_schema()
        ) AS found",
    )
    .get_result(connection)
    .await
    .map_err(failed)?;
    if foreign.found {
        return Err("it has tables, but no record of Prisma's migrations.".to_owned());
    }

    connection.batch_execute(RECORD).await.map_err(failed)?;

    let applied: Vec<Applied> = diesel::sql_query(
        r#"SELECT migration_name::text, finished_at IS NOT NULL AS is_finished
        FROM "_prisma_migrations" WHERE rolled_back_at IS NULL"#,
    )
    .load(connection)
    .await
    .map_err(failed)?;
    if let Some(broken) = applied.iter().find(|migration| !migration.is_finished) {
        return Err(format!(
            "the migration {} failed before. Repair it with Prisma first.",
            broken.migration_name
        ));
    }

    let mut count = 0;
    for (name, sql) in MIGRATIONS {
        if applied
            .iter()
            .any(|migration| migration.migration_name == *name)
        {
            continue;
        }

        connection
            .transaction(async |connection| {
                connection.batch_execute(sql).await?;
                record(connection, name, sql).await
            })
            .await
            .map_err(|error| format!("the migration {name} failed: {error}."))?;
        info!("Applied the database migration {name}.");
        count += 1;
    }

    Ok(count)
}

/// Writes down that a migration was applied.
async fn record(
    connection: &mut AsyncPgConnection,
    name: &str,
    sql: &str,
) -> diesel::QueryResult<()> {
    let checksum: String = Sha256::digest(sql)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();

    diesel::insert_into(prisma_migrations::table)
        .values((
            prisma_migrations::id.eq(diesel::dsl::sql::<Text>("gen_random_uuid()::text")),
            prisma_migrations::checksum.eq(checksum),
            prisma_migrations::finished_at.eq(diesel::dsl::now),
            prisma_migrations::migration_name.eq(name),
            prisma_migrations::applied_steps_count.eq(1),
        ))
        .execute(connection)
        .await?;
    Ok(())
}

// Hearing about changes that other programs, such as the dashboard, make in the database.

const RETRY_DELAY: Duration = Duration::from_secs(1);

/// How often a quiet connection is checked, since a lost one looks the same as a quiet one.
const CHECK_EVERY: Duration = Duration::from_secs(30);

/// Something to react to.
#[derive(Debug, PartialEq, Eq)]
pub enum Notice {
    /// What was sent on a channel.
    Received { channel: String, payload: String },
    /// Nothing was heard for a moment, so anything may have changed.
    Missed,
}

/// Listens for as long as the program runs.
///
/// # Errors
///
/// Returns an error only when the address isn't one.
pub async fn listen(
    address: &str,
    channels: &[&str],
    mut handle: impl FnMut(Notice),
) -> Result<Infallible, String> {
    let target = Target::parse(address)?;
    let commands: String = channels
        .iter()
        .map(|channel| format!("LISTEN \"{channel}\";"))
        .collect();
    let mut outage = Outage::new("trying again every second");
    let mut was_listening = false;

    loop {
        let problem = match target.connect().await {
            Ok(mut connection) => match connection.batch_execute(&commands).await {
                Ok(()) => {
                    if let Some(lasted) = outage.recover() {
                        info!(
                            "Changes in the database are heard again after {}.",
                            log::duration(lasted)
                        );
                    }

                    if was_listening {
                        handle(Notice::Missed);
                    }

                    was_listening = true;

                    receive(&mut connection, &mut handle).await
                }
                Err(error) => error.to_string(),
            },
            Err(error) => error.to_string(),
        };

        if let Some(progress) = outage.fail() {
            warning!("Changes in the database can't be heard ({problem}); {progress}.");
        }

        time::sleep(RETRY_DELAY).await;
    }
}

/// Passes on notices until the connection is lost.
///
/// # Returns
///
/// Why it was lost.
async fn receive(connection: &mut AsyncPgConnection, handle: &mut impl FnMut(Notice)) -> String {
    loop {
        let next = {
            let mut notices = std::pin::pin!(connection.notifications_stream());
            time::timeout(CHECK_EVERY, notices.next()).await
        };

        match next {
            Ok(Some(Ok(notice))) => handle(Notice::Received {
                channel: notice.channel,
                payload: notice.payload,
            }),
            Ok(Some(Err(error))) => return error.to_string(),
            Ok(None) => return "the connection closed".to_owned(),
            Err(_) => {
                match time::timeout(CHECK_EVERY, connection.batch_execute("SELECT 1")).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => return error.to_string(),
                    Err(_) => return "it stopped answering".to_owned(),
                }
            }
        }
    }
}

// Record IDs, which count up from 1 in each server.

/// The tables whose IDs count up from 1 in each server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CountedTable {
    AuditEntry,
    BanRequest,
    CustomCommandRun,
    DetectionAccountLink,
    DetectionAction,
    DetectionCase,
    DetectionCaseEvent,
    DetectionGap,
    DetectionName,
    DetectionSignal,
    DetectionSkip,
    Infraction,
    InfractionEvidence,
    InfractionRemovalJob,
    MessageReport,
    ModeratorNote,
    TierGrant,
}

/// Gives out the next IDs for a table in a server.
///
/// Inside a transaction, the server's counter for that table stays locked until it ends, so IDs
/// are given out in the order rows are written, and a transaction that's undone takes its count
/// back with it. Outside one, an ID whose row is never written is skipped.
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn next_ids(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    table: CountedTable,
    count: i32,
) -> diesel::QueryResult<std::ops::RangeInclusive<i32>> {
    if count <= 0 {
        // This is empty.
        return Ok(1..=count);
    }

    let last: i32 = diesel::insert_into(id_counter::table)
        .values((
            id_counter::guild_id.eq(guild_id),
            id_counter::kind.eq(format!("{table:?}")),
            id_counter::value.eq(count),
        ))
        .on_conflict((id_counter::guild_id, id_counter::kind))
        .do_update()
        .set(id_counter::value.eq(id_counter::value + excluded(id_counter::value)))
        .returning(id_counter::value)
        .get_result(connection)
        .await?;

    Ok(last - count + 1..=last)
}

/// Gives out the next ID for a table in a server, like [`next_ids`].
///
/// # Errors
///
/// Returns an error when the query fails.
pub async fn next_id(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    table: CountedTable,
) -> diesel::QueryResult<i32> {
    Ok(*next_ids(connection, guild_id, table, 1).await?.end())
}

/// Reads a record ID that someone typed or that a button carried, with or without a leading `#`.
pub fn parse_record_id(value: &str) -> Option<i32> {
    let value = value.trim();
    let digits = value.strip_prefix('#').unwrap_or(value);

    if digits.len() > 10 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|id| *id >= 1)
}

// Turns PostgreSQL's own enums into Rust's.

/// Declares an enum with the values a PostgreSQL enum has.
macro_rules! enumeration {
    ($name:ident, $type_name:literal, $sql_type:ident { $($value:ident),+ $(,)? }) => {
        #[doc = concat!("How the database knows [`", stringify!($name), "`].")]
        #[derive(diesel::query_builder::QueryId, diesel::sql_types::SqlType)]
        #[diesel(postgres_type(name = $type_name))]
        pub struct $sql_type;

        #[derive(
            Clone, Copy, Debug, PartialEq, Eq, Hash,
            diesel::deserialize::FromSqlRow, diesel::expression::AsExpression,
        )]
        #[diesel(sql_type = $sql_type)]
        pub enum $name {
            $($value),+
        }

        impl $name {
            pub const ALL: &'static [Self] = &[$(Self::$value),+];

            /// Gets the value's name, as it's stored.
            pub fn name(self) -> &'static str {
                match self {
                    $(Self::$value => stringify!($value)),+
                }
            }
        }

        impl diesel::serialize::ToSql<$sql_type, diesel::pg::Pg> for $name {
            fn to_sql<'b>(
                &'b self,
                output: &mut diesel::serialize::Output<'b, '_, diesel::pg::Pg>,
            ) -> diesel::serialize::Result {
                std::io::Write::write_all(output, self.name().as_bytes())?;
                Ok(diesel::serialize::IsNull::No)
            }
        }

        impl diesel::deserialize::FromSql<$sql_type, diesel::pg::Pg> for $name {
            fn from_sql(value: diesel::pg::PgValue<'_>) -> diesel::deserialize::Result<Self> {
                Self::ALL
                    .iter()
                    .copied()
                    .find(|known| known.name().as_bytes() == value.as_bytes())
                    .ok_or_else(|| concat!("unknown ", $type_name).into())
            }
        }
    };
}

pub(crate) use enumeration;
