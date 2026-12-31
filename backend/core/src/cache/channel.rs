//! What Repaint remembers about a channel or thread: what its commands, its log and the dashboard
//! read.

use serde::{Deserialize, Serialize};
use twilight_model::{
    channel::{ChannelType, permission_overwrite::PermissionOverwriteType},
    guild::Permissions,
    id::{
        Id,
        marker::{EmojiMarker, GenericMarker, TagMarker},
    },
};

use crate::{
    cache::fields::{all_bits, or_default},
    ids::{ChannelId, UserId},
};

/// Set on a channel that the bot can't view. Its name and settings are then made up by Discord.
const OBFUSCATED_FLAG: u64 = 1 << 17;

/// A channel or thread. A field its type doesn't have is none.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Channel {
    pub id: ChannelId,
    #[serde(rename = "type")]
    pub kind: ChannelType,
    #[serde(default, deserialize_with = "or_default")]
    pub flags: u64,
    pub name: Option<Box<str>>,
    /// Its category, or a thread's channel.
    pub parent_id: Option<ChannelId>,
    pub position: Option<i64>,
    #[serde(default, deserialize_with = "or_default")]
    pub permission_overwrites: Box<[Overwrite]>,
    #[serde(default, deserialize_with = "or_default")]
    pub nsfw: bool,
    pub topic: Option<Box<str>>,
    pub rate_limit_per_user: Option<u32>,
    pub bitrate: Option<u32>,
    pub user_limit: Option<u32>,
    #[serde(default, deserialize_with = "or_default")]
    pub available_tags: Box<[ForumTag]>,
    pub default_reaction_emoji: Option<Box<DefaultReaction>>,
    /// Who started a thread.
    pub owner_id: Option<UserId>,
    pub thread_metadata: Option<Box<ThreadMetadata>>,
}

impl Channel {
    pub fn is_thread(&self) -> bool {
        matches!(
            self.kind,
            ChannelType::AnnouncementThread
                | ChannelType::PublicThread
                | ChannelType::PrivateThread
        )
    }

    /// Whether messages can be sent in it.
    pub fn has_messages(&self) -> bool {
        self.is_thread()
            || matches!(
                self.kind,
                ChannelType::GuildText
                    | ChannelType::GuildAnnouncement
                    | ChannelType::GuildVoice
                    | ChannelType::GuildStageVoice
            )
    }

    /// Checks whether the bot can't view it, so its name and settings aren't the real ones.
    pub fn is_hidden(&self) -> bool {
        self.flags & OBFUSCATED_FLAG != 0
    }
}

/// What a role or member may do in one channel, unlike in the rest of the server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Overwrite {
    pub id: Id<GenericMarker>,
    #[serde(rename = "type")]
    pub kind: PermissionOverwriteType,
    #[serde(deserialize_with = "all_bits")]
    pub allow: Permissions,
    #[serde(deserialize_with = "all_bits")]
    pub deny: Permissions,
}

/// A tag for a forum's posts.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ForumTag {
    pub id: Id<TagMarker>,
    pub name: Box<str>,
    #[serde(default, deserialize_with = "or_default")]
    pub moderated: bool,
    pub emoji_id: Option<Id<EmojiMarker>>,
    pub emoji_name: Option<Box<str>>,
}

/// The reaction a forum suggests on its posts.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct DefaultReaction {
    pub emoji_id: Option<Id<EmojiMarker>>,
    pub emoji_name: Option<Box<str>>,
}

/// Whether a thread is archived or locked, and when that happens. Times stay as Discord wrote
/// them, since the log shows them.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ThreadMetadata {
    pub archived: bool,
    pub archive_timestamp: Box<str>,
    pub auto_archive_duration: u32,
    #[serde(default, deserialize_with = "or_default")]
    pub locked: bool,
    pub invitable: Option<bool>,
    pub create_timestamp: Option<Box<str>>,
}
