//! Discord's IDs, named by what they belong to so one can't be passed for another.

use twilight_model::id::{Id, marker};

pub type ChannelId = Id<marker::ChannelMarker>;
pub type GuildId = Id<marker::GuildMarker>;
pub type MessageId = Id<marker::MessageMarker>;
pub type RoleId = Id<marker::RoleMarker>;
pub type UserId = Id<marker::UserMarker>;

/// When Discord started counting, in milliseconds since 1970.
const DISCORD_EPOCH: i64 = 1_420_070_400_000;

/// Gets when something was made, which every ID holds, in milliseconds since 1970.
pub fn created_at<Kind>(id: Id<Kind>) -> i64 {
    (id.get() >> 22) as i64 + DISCORD_EPOCH
}
