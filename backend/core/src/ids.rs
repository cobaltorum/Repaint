//! Discord's IDs, named by what they belong to so one can't be passed for another.

use twilight_model::id::{Id, marker};

pub type ChannelId = Id<marker::ChannelMarker>;
pub type GuildId = Id<marker::GuildMarker>;
pub type MessageId = Id<marker::MessageMarker>;
pub type RoleId = Id<marker::RoleMarker>;
pub type UserId = Id<marker::UserMarker>;
