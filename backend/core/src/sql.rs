//! What features' queries share: Discord's IDs in the database, where they're text, and locks.

use std::io::Write;

use diesel::{
    QueryResult,
    deserialize::{self, FromSql, FromSqlRow},
    expression::AsExpression,
    pg::{Pg, PgValue},
    serialize::{self, IsNull, Output, ToSql},
    sql_query,
    sql_types::Text,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use twilight_model::id::Id;

/// An ID that's saved as text.
#[derive(AsExpression, Debug, FromSqlRow)]
#[diesel(sql_type = Text)]
pub struct SavedId<Kind: 'static>(pub Id<Kind>);

// Deriving these would ask the same of `Kind`, which only says what it's the ID of.
impl<Kind> Clone for SavedId<Kind> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<Kind> Copy for SavedId<Kind> {}

impl<Kind> From<SavedId<Kind>> for Id<Kind> {
    fn from(saved: SavedId<Kind>) -> Self {
        saved.0
    }
}

impl<Kind: 'static> FromSql<Text, Pg> for SavedId<Kind> {
    fn from_sql(value: PgValue<'_>) -> deserialize::Result<Self> {
        let text = std::str::from_utf8(value.as_bytes())?;
        Ok(Self(text.parse()?))
    }
}

impl<Kind: std::fmt::Debug + 'static> ToSql<Text, Pg> for SavedId<Kind> {
    fn to_sql<'b>(&'b self, output: &mut Output<'b, '_, Pg>) -> serialize::Result {
        write!(output, "{}", self.0)?;
        Ok(IsNull::No)
    }
}

/// Waits for whoever else does something under the same key, also in other copies of Repaint. The
/// transaction's end lets them go on.
pub async fn lock(connection: &mut AsyncPgConnection, key: &str) -> QueryResult<()> {
    sql_query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind::<Text, _>(key)
        .execute(connection)
        .await
        .map(drop)
}
