//! What Repaint remembers about a server itself, and its roles.

use serde::{Deserialize, Serialize};
use twilight_model::{
    guild::Permissions,
    id::{Id, marker::EmojiMarker},
};

use crate::{
    cache::fields::{all_bits, or_default},
    ids::{ChannelId, GuildId, RoleId, UserId},
};

/// A server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Guild {
    pub id: GuildId,
    pub name: Box<str>,
    pub description: Option<Box<str>>,
    pub icon: Option<Box<str>>,
    pub banner: Option<Box<str>>,
    pub owner_id: UserId,
    pub rules_channel_id: Option<ChannelId>,
    pub system_channel_id: Option<ChannelId>,
    /// The language its members mostly use, such as `en-US`.
    #[serde(default, deserialize_with = "or_default")]
    pub preferred_locale: Box<str>,
    /// How many boosts the server has.
    pub premium_subscription_count: Option<u32>,
    /// How far members boosted the server, which decides how large its files may be.
    #[serde(default, deserialize_with = "or_default")]
    pub premium_tier: u8,
    #[serde(default, deserialize_with = "or_default")]
    pub emojis: Box<[Emoji]>,
    /// Whether Discord has an outage that affects the server.
    #[serde(default, deserialize_with = "or_default")]
    pub unavailable: bool,
}

/// A server's own emoji.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Emoji {
    pub id: Id<EmojiMarker>,
    pub name: Option<Box<str>>,
    #[serde(default, deserialize_with = "or_default")]
    pub animated: bool,
}

/// A role.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Role {
    pub id: RoleId,
    pub name: Box<str>,
    pub position: i64,
    #[serde(deserialize_with = "all_bits")]
    pub permissions: Permissions,
    #[serde(default, deserialize_with = "or_default")]
    pub colors: RoleColors,
    #[serde(default, deserialize_with = "or_default")]
    pub hoist: bool,
    #[serde(default, deserialize_with = "or_default")]
    pub managed: bool,
    #[serde(default, deserialize_with = "or_default")]
    pub mentionable: bool,
    pub icon: Option<Box<str>>,
    pub unicode_emoji: Option<Box<str>>,
}

/// A role's colors. The last two make a gradient.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct RoleColors {
    #[serde(rename = "primary_color")]
    pub primary: u32,
    #[serde(rename = "secondary_color")]
    pub secondary: Option<u32>,
    #[serde(rename = "tertiary_color")]
    pub tertiary: Option<u32>,
}
