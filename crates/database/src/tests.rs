//! The database against a real PostgreSQL, in a container that removes itself. They need Docker.

use std::{collections::BTreeSet, env, fmt::Write, fs, time::Duration};

use diesel::{
    ExpressionMethods, QueryDsl, QueryableByName,
    sql_types::{Bool, Text},
};
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use repaint_service::testing::postgres_server;
use tokio::sync::{OnceCell, mpsc};

use super::*;
use crate::{
    connect::Target,
    tables::{TierGrantSource, tier_grant},
};

/// Creates an empty database of the test's own.
async fn create(name: &str) -> String {
    static READY: OnceCell<()> = OnceCell::const_new();
    let server = postgres_server();
    let target = Target::parse(&format!("{server}/postgres")).unwrap();

    // The image starts PostgreSQL twice, and only opens the port the second time.
    READY
        .get_or_init(|| async {
            for _ in 0..300 {
                if target.connect().await.is_ok() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("PostgreSQL doesn't start");
        })
        .await;

    let mut connection = target.connect().await.unwrap();
    connection
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .await
        .unwrap();
    format!("{server}/{name}")
}

#[derive(QueryableByName)]
struct Column {
    #[diesel(sql_type = Text)]
    table_name: String,
    #[diesel(sql_type = Text)]
    column_name: String,
    #[diesel(sql_type = Text)]
    type_name: String,
    #[diesel(sql_type = Bool)]
    is_nullable: bool,
    #[diesel(sql_type = Bool)]
    is_key: bool,
}

#[derive(QueryableByName)]
struct EnumValue {
    #[diesel(sql_type = Text)]
    type_name: String,
    #[diesel(sql_type = Text)]
    value: String,
}

#[derive(QueryableByName)]
struct Reference {
    #[diesel(sql_type = Text)]
    child: String,
    #[diesel(sql_type = Text)]
    parent: String,
}

fn snake_case(name: &str) -> String {
    let mut snake = String::new();
    for (index, letter) in name.char_indices() {
        if letter.is_uppercase() && index > 0 {
            snake.push('_');
        }
        snake.extend(letter.to_lowercase());
    }
    snake
}

/// Writes `tables.rs` for what's in a database.
async fn describe(address: &str) -> String {
    let mut connection = Target::parse(address).unwrap().connect().await.unwrap();
    let columns: Vec<Column> = diesel::sql_query(
        "SELECT class.relname::text AS table_name, attname::text AS column_name,
            CASE WHEN type.typcategory = 'A' THEN element.typname || '[]' ELSE type.typname::text END
                AS type_name,
            NOT attnotnull AS is_nullable,
            coalesce(attnum = ANY(key.indkey), false) AS is_key
        FROM pg_attribute
        JOIN pg_class class ON class.oid = attrelid
        JOIN pg_type type ON type.oid = atttypid
        LEFT JOIN pg_type element ON element.oid = type.typelem
        LEFT JOIN pg_index key ON key.indrelid = attrelid AND key.indisprimary
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND attnum > 0
            AND NOT attisdropped AND relname <> '_prisma_migrations'
        ORDER BY relname COLLATE \"C\", attnum",
    )
    .load(&mut connection)
    .await
    .unwrap();
    let values: Vec<EnumValue> = diesel::sql_query(
        "SELECT typname::text AS type_name, enumlabel::text AS value
        FROM pg_enum JOIN pg_type ON pg_type.oid = enumtypid
        ORDER BY typname COLLATE \"C\", enumsortorder",
    )
    .load(&mut connection)
    .await
    .unwrap();
    let references: Vec<Reference> = diesel::sql_query(
        "SELECT DISTINCT child.relname::text COLLATE \"C\" AS child,
            parent.relname::text COLLATE \"C\" AS parent
        FROM pg_constraint
        JOIN pg_class child ON child.oid = conrelid
        JOIN pg_class parent ON parent.oid = confrelid
        WHERE contype = 'f' AND conrelid <> confrelid
        ORDER BY child, parent",
    )
    .load(&mut connection)
    .await
    .unwrap();

    let mut text = "//! The main database's tables and enums. Generated from its migrations; write it again with\n\
        //! `UPDATE_TABLES=1 cargo test -p repaint-database tables`.\n\n\
        use crate::enumeration::enumeration;\n"
        .to_owned();

    for values in values.chunk_by(|one, next| one.type_name == next.type_name) {
        let name = &values[0].type_name;
        let labels: Vec<_> = values.iter().map(|value| value.value.as_str()).collect();
        writeln!(
            text,
            "\nenumeration!({name}, \"{name}\", {name}Type {{ {} }});",
            labels.join(", ")
        )
        .unwrap();
    }

    for columns in columns.chunk_by(|one, next| one.table_name == next.table_name) {
        let name = &columns[0].table_name;
        let key: Vec<_> = columns
            .iter()
            .filter(|column| column.is_key)
            .map(|column| column.column_name.as_str())
            .collect();
        let enums: BTreeSet<_> = columns
            .iter()
            .map(|column| column.type_name.trim_end_matches("[]"))
            .filter(|kind| values.iter().any(|value| value.type_name == *kind))
            .map(|kind| format!("{kind}Type"))
            .collect();

        text.push_str("\ndiesel::table! {\n");
        if !enums.is_empty() {
            let enums: Vec<_> = enums.into_iter().collect();
            text.push_str("    use diesel::sql_types::*;\n");
            writeln!(text, "    use super::{{{}}};\n", enums.join(", ")).unwrap();
        }
        writeln!(text, "    #[sql_name = \"{name}\"]").unwrap();
        writeln!(text, "    {} ({}) {{", snake_case(name), key.join(", ")).unwrap();
        for column in columns {
            let (element, is_list) = match column.type_name.strip_suffix("[]") {
                Some(element) => (element, true),
                None => (column.type_name.as_str(), false),
            };
            let mut kind = match element {
                "text" => "Text".to_owned(),
                "int4" => "Integer".to_owned(),
                "int8" => "BigInt".to_owned(),
                "float8" => "Double".to_owned(),
                "bool" => "Bool".to_owned(),
                "jsonb" => "Jsonb".to_owned(),
                "bytea" => "Bytea".to_owned(),
                "timestamptz" => "Timestamptz".to_owned(),
                "date" => "Date".to_owned(),
                name if values.iter().any(|value| value.type_name == name) => {
                    format!("{name}Type")
                }
                other => panic!("{name}.{} is a {other}", column.column_name),
            };
            if is_list {
                kind = format!("Array<{kind}>");
            }
            if column.is_nullable {
                kind = format!("Nullable<{kind}>");
            }

            // These can't be used as names in Rust.
            if ["type", "ref", "match"].contains(&column.column_name.as_str()) {
                writeln!(text, "        #[sql_name = \"{}\"]", column.column_name).unwrap();
                writeln!(text, "        {}_ -> {kind},", column.column_name).unwrap();
            } else {
                writeln!(text, "        {} -> {kind},", column.column_name).unwrap();
            }
        }
        text.push_str("    }\n}\n");
    }

    text.push('\n');
    for Reference { child, parent } in references {
        writeln!(
            text,
            "diesel::allow_tables_to_appear_in_same_query!({}, {});",
            snake_case(&child),
            snake_case(&parent)
        )
        .unwrap();
    }
    text
}

#[tokio::test]
async fn tables_match_the_migrations() {
    let address = create("tables").await;
    assert!(migrate(&address).await.unwrap() > 10);
    // Another start finds nothing left to do.
    assert_eq!(migrate(&address).await.unwrap(), 0);

    let expected = describe(&address).await;
    if env::var_os("UPDATE_TABLES").is_some() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/tables.rs");
        fs::write(path, expected).unwrap();
        return;
    }
    assert!(
        include_str!("tables.rs") == expected,
        "tables.rs is out of date; see its first lines"
    );
}

#[tokio::test]
async fn stops_at_a_database_it_should_not_touch() {
    let address = create("foreign_tables").await;
    let mut connection = Target::parse(&address).unwrap().connect().await.unwrap();
    connection
        .batch_execute("CREATE TABLE something (id INTEGER)")
        .await
        .unwrap();
    let error = migrate(&address).await.unwrap_err();
    assert!(error.contains("no record"), "{error}");

    let address = create("failed_before").await;
    migrate(&address).await.unwrap();
    let mut connection = Target::parse(&address).unwrap().connect().await.unwrap();
    connection
        .batch_execute(
            "UPDATE _prisma_migrations SET finished_at = NULL
            WHERE migration_name = '20261213000000_init'",
        )
        .await
        .unwrap();
    let error = migrate(&address).await.unwrap_err();
    assert!(error.contains("20261213000000_init failed"), "{error}");
}

#[tokio::test]
async fn counts_ids_in_each_server() {
    let address = create("ids").await;
    migrate(&address).await.unwrap();
    let database = Database::new(&address).unwrap();
    let mut connection = database.get().await.unwrap();

    let mut next = async |guild: &str, table, count| {
        let ids = next_ids(&mut connection, guild, table, count)
            .await
            .unwrap();
        ids.collect::<Vec<_>>()
    };
    assert_eq!(next("1", CountedTable::Infraction, 1).await, [1]);
    assert_eq!(next("1", CountedTable::Infraction, 3).await, [2, 3, 4]);
    assert_eq!(next("1", CountedTable::TierGrant, 1).await, [1]);
    assert_eq!(next("2", CountedTable::Infraction, 1).await, [1]);
    assert!(next("2", CountedTable::Infraction, 0).await.is_empty());
}

#[tokio::test]
async fn stores_enums_and_times() {
    let address = create("enums").await;
    migrate(&address).await.unwrap();
    let database = Database::new(&address).unwrap();
    let mut connection = database.get().await.unwrap();
    let expires_at: jiff::Timestamp = "2100-01-01T00:00:00.123Z".parse().unwrap();

    diesel::insert_into(tier_grant::table)
        .values((
            tier_grant::id.eq(1),
            tier_grant::guild_id.eq("1"),
            tier_grant::tier.eq(1),
            tier_grant::source.eq(TierGrantSource::Manual),
            tier_grant::granted_by.eq("2"),
            tier_grant::expires_at.eq(Some(expires_at)),
        ))
        .execute(&mut connection)
        .await
        .unwrap();
    let stored: (TierGrantSource, Option<jiff::Timestamp>) = tier_grant::table
        .filter(tier_grant::source.eq(TierGrantSource::Manual))
        .select((tier_grant::source, tier_grant::expires_at))
        .first(&mut connection)
        .await
        .unwrap();
    assert_eq!(stored, (TierGrantSource::Manual, Some(expires_at)));
}

#[tokio::test]
async fn hears_changes_and_says_when_it_may_have_missed_some() {
    let address = create("notices").await;
    let (sender, mut notices) = mpsc::unbounded_channel();
    let listening = address.clone();
    tokio::spawn(async move {
        listen(&listening, &["config_updated"], |notice| {
            let _ = sender.send(notice);
        })
        .await
    });
    let mut connection = Target::parse(&address).unwrap().connect().await.unwrap();
    let mut next = async |command: &str| {
        for _ in 0..50 {
            connection.batch_execute(command).await.unwrap();
            let waiting = Duration::from_millis(200);
            if let Ok(notice) = tokio::time::timeout(waiting, notices.recv()).await {
                return notice.unwrap();
            }
        }
        panic!("nothing was heard");
    };

    let received = next("SELECT pg_notify('config_updated', '42')").await;
    assert_eq!(
        received,
        Notice::Received {
            channel: "config_updated".to_owned(),
            payload: "42".to_owned()
        }
    );

    let lost = "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = 'notices' AND pid <> pg_backend_pid()";
    assert_eq!(next(lost).await, Notice::Missed);
}

#[test]
fn reads_record_ids() {
    assert_eq!(parse_record_id(" #12 "), Some(12));
    assert_eq!(parse_record_id("2147483647"), Some(i32::MAX));
    for wrong in ["", "#", "0", "+1", "-1", "2147483648", "00000000001", "1a"] {
        assert_eq!(parse_record_id(wrong), None, "{wrong}");
    }
}

#[test]
fn reads_addresses_the_way_the_typescript_version_does() {
    let has_tls = |options: &str| {
        let address = format!("postgresql://user:p%40ss@localhost:5432/repaint{options}");
        let target = Target::parse(&address).unwrap();
        assert_eq!(target.config.get_password(), Some(&b"p@ss"[..]));
        target.tls.is_some()
    };

    assert!(!has_tls(""));
    assert!(!has_tls("?sslmode=disable&schema=public"));
    assert!(has_tls("?sslmode=require"));
    assert!(has_tls("?connect_timeout=5&sslmode=verify-full"));

    let error = Target::parse("not an address with a secret").err().unwrap();
    assert!(!error.contains("secret"));
}
