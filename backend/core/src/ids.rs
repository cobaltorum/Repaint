//! Discord's IDs, named by what they belong to so one can't be passed for another.

use twilight_model::id::{Id, marker};

pub type ChannelId = Id<marker::ChannelMarker>;
pub type GuildId = Id<marker::GuildMarker>;
pub type MessageId = Id<marker::MessageMarker>;
pub type RoleId = Id<marker::RoleMarker>;
pub type UserId = Id<marker::UserMarker>;

/// When Discord started counting, in milliseconds since 1970.
const DISCORD_EPOCH: i64 = 1_420_070_400_000;

/// Gets the lowest ID that something made at a time can have.
///
/// # Arguments
///
/// * `time` - Milliseconds since 1970.
pub fn first_id_at<Kind>(time: i64) -> Id<Kind> {
    let since = u64::try_from(time - DISCORD_EPOCH).unwrap_or_default();
    Id::new((since << 22).max(1))
}

/// Gets when something was made, which every ID holds, in milliseconds since 1970.
pub fn created_at<Kind>(id: Id<Kind>) -> i64 {
    (id.get() >> 22) as i64 + DISCORD_EPOCH
}
