//! Discord's IDs in the database, where they're text.

use std::io::Write;

use diesel::{
    deserialize::{self, FromSql, FromSqlRow},
    expression::AsExpression,
    pg::{Pg, PgValue},
    serialize::{self, IsNull, Output, ToSql},
    sql_types::Text,
};
use twilight_model::id::Id;

/// An ID that's saved as text.
#[derive(AsExpression, Clone, Copy, Debug, FromSqlRow)]
#[diesel(sql_type = Text)]
pub struct SavedId<Kind: 'static>(pub Id<Kind>);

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
