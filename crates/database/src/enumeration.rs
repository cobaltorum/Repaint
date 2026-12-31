//! Turns PostgreSQL's own enums into Rust's.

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
