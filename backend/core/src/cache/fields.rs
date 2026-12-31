//! How fields that Discord may leave out, or send in its own way, are read.

use serde::{Deserialize, Deserializer};
use twilight_model::guild::Permissions;

/// Reads a field's default when it's null.
pub fn or_default<'de, D, Field>(deserializer: D) -> Result<Field, D::Error>
where
    D: Deserializer<'de>,
    Field: Default + Deserialize<'de>,
{
    Ok(Option::deserialize(deserializer)?.unwrap_or_default())
}

/// Reads a field that's there, which may be null. With a default, one left out is none.
pub fn present<'de, D, Field>(deserializer: D) -> Result<Option<Field>, D::Error>
where
    D: Deserializer<'de>,
    Field: Deserialize<'de>,
{
    Field::deserialize(deserializer).map(Some)
}

/// Reads permissions with every bit Discord sent. Twilight drops the ones it doesn't know, and
/// writing a channel's permissions back would then remove them.
pub fn all_bits<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Permissions, D::Error> {
    let bits: Box<str> = Deserialize::deserialize(deserializer)?;

    bits.parse()
        .map(Permissions::from_bits_retain)
        .map_err(|_| serde::de::Error::custom("invalid permissions"))
}
