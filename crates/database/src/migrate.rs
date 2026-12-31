//! Brings the database's schema up to date, the way `prisma migrate deploy` does. It takes the
//! same lock and keeps the same record, so Prisma and the TypeScript version see one history.

use diesel::{
    ExpressionMethods, QueryableByName,
    sql_types::{Bool, Text},
};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl, SimpleAsyncConnection};
use repaint_service::info;
use sha2::{Digest, Sha256};

use crate::connect::Target;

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
