use serde::Deserialize;
use twilight_http_ratelimiting::Method;
use twilight_model::id::{
    Id,
    marker::{AuditLogEntryMarker, GenericMarker},
};

use super::{Discord, DiscordError, Request};
use crate::ids::{ChannelId, GuildId, UserId};

/// The kind of entry about messages that were deleted one at a time.
pub const MESSAGE_DELETE: u16 = 72;

/// The most entries that are read.
const LIMIT: usize = 25;

/// An audit log entry about messages someone deleted.
#[derive(Clone, Debug)]
pub struct DeletionEntry {
    pub id: Id<AuditLogEntryMarker>,
    pub executor_id: Option<UserId>,
    /// Whose messages they were.
    pub author_id: UserId,
    pub channel_id: ChannelId,
    /// How many messages it's about. Discord raises this instead of adding entries.
    pub count: u64,
}

/// An entry as Discord sends it.
#[derive(Debug, Deserialize)]
pub struct RawDeletionEntry {
    id: Id<AuditLogEntryMarker>,
    action_type: u16,
    user_id: Option<UserId>,
    target_id: Option<Id<GenericMarker>>,
    options: Option<Options>,
}

#[derive(Debug, Deserialize)]
struct Options {
    channel_id: Option<ChannelId>,
    count: Option<String>,
}

impl RawDeletionEntry {
    pub fn read(self) -> Option<DeletionEntry> {
        let options = self
            .options
            .filter(|_| self.action_type == MESSAGE_DELETE)?;
        Some(DeletionEntry {
            id: self.id,
            executor_id: self.user_id,
            author_id: self.target_id?.cast(),
            channel_id: options.channel_id?,
            count: options
                .count
                .and_then(|count| count.parse().ok())
                .unwrap_or(1),
        })
    }
}

impl Discord {
    /// Gets a server's latest audit log entries about messages that were deleted.
    pub async fn deletion_entries(
        &self,
        guild_id: GuildId,
    ) -> Result<Vec<DeletionEntry>, DiscordError> {
        #[derive(Deserialize)]
        struct Log {
            audit_log_entries: Vec<RawDeletionEntry>,
        }

        let path =
            format!("guilds/{guild_id}/audit-logs?action_type={MESSAGE_DELETE}&limit={LIMIT}");
        let log: Log = self.send(Request::new(Method::Get, path)).await?;
        let entries = log.audit_log_entries.into_iter();
        Ok(entries.filter_map(RawDeletionEntry::read).collect())
    }
}
