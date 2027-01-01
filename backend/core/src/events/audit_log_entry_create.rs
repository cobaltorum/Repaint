//! Entries of a server's audit log, where punishments that Repaint had no part in show up.

use std::sync::Arc;

use repaint_database::tables::InfractionAction;
use serde::Deserialize;
use serde_json::Value;
use twilight_model::id::{Id, marker::AuditLogEntryMarker};

use super::read;
use crate::{
    app::App,
    lib::{
        discord::{MESSAGE_DELETE, RawDeletionEntry},
        handling::Failure,
        infractions::Native,
        utils::{GuildId, UserId},
    },
};

const KICK: u16 = 20;
const BAN: u16 = 22;
const UNBAN: u16 = 23;
const MEMBER_UPDATE: u16 = 24;

#[derive(Deserialize)]
struct Payload {
    id: Id<AuditLogEntryMarker>,
    guild_id: GuildId,
    action_type: u16,
    user_id: Option<UserId>,
    /// Not always an ID, for what isn't about a member.
    target_id: Option<String>,
    reason: Option<String>,
    #[serde(default)]
    changes: Vec<Change>,
}

#[derive(Deserialize)]
struct Change {
    key: String,
    #[serde(default)]
    new_value: Value,
}

pub async fn handle(app: &Arc<App>, data: &str) -> Result<(), Failure> {
    let entry: Payload = read(data)?;
    if entry.action_type == MESSAGE_DELETE {
        let deletion: RawDeletionEntry = read(data)?;
        if let Some(deletion) = deletion.read() {
            app.deletions.observe_entry(entry.guild_id, deletion);
        }
        return Ok(());
    }

    let target_id = entry.target_id.and_then(|id| id.parse().ok());
    let (Some(executor_id), Some(target_id)) = (entry.user_id, target_id) else {
        return Ok(());
    };

    // Repaint's own bans can delete messages that reports are about too.
    if entry.action_type == BAN {
        app.deletions
            .observe_ban(entry.guild_id, target_id, Some(executor_id));
    }

    if entry.action_type == KICK {
        let own = Arc::clone(app);
        let guild_id = entry.guild_id;
        app.in_background(guild_id, "Note a kick.", async move {
            let settings = own.settings.guild(guild_id).await?;
            own.note_kick(&settings, target_id).await
        });
    }

    if app.cache.me().is_some_and(|me| me.user.id == executor_id) {
        return Ok(());
    }

    let mut expires_at = None;
    let action = match entry.action_type {
        KICK => InfractionAction::Kick,
        BAN => InfractionAction::Ban,
        UNBAN => InfractionAction::Unban,
        MEMBER_UPDATE => {
            let mut changes = entry.changes.into_iter();
            let timeout = changes.find(|change| change.key == "communication_disabled_until");
            match timeout.map(|timeout| timeout.new_value) {
                Some(Value::Null) => InfractionAction::Unmute,
                Some(Value::String(until)) => {
                    expires_at = until.parse().ok();
                    if expires_at.is_none() {
                        return Ok(());
                    }
                    InfractionAction::Mute
                }
                _ => return Ok(()),
            }
        }
        _ => return Ok(()),
    };

    app.record_native(Native {
        id: entry.id,
        action,
        guild_id: entry.guild_id,
        target_id,
        executor_id,
        expires_at,
        reason: entry.reason,
    })
    .await
}
