//! Reactions that moderators set up to mute whoever wrote a message, or delete their messages.

mod manage;
mod queries;
mod reaction;
mod run;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use repaint_config::quick_actions::{QuickActionAccess, ScopeKind};
use tokio::time::Instant;
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    busy::Busy,
    cache::{Cache, channel::Channel, member::Member},
    handling::Failure,
    ids::{GuildId, UserId},
    logging::names,
};
pub use manage::{Input, MAX_PURGE, Subcommand};
use queries::{QuickMute, QuickPurge};
pub use reaction::Reaction;
pub use run::Reacted;

/// How long what members set up is remembered.
const REMEMBERED: Duration = Duration::from_secs(5 * 60);

/// The most members it's remembered for.
const MAX_REMEMBERED: usize = 10_000;

/// What a reaction does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum QuickAction {
    Mute,
    Purge,
}

/// What a member set up.
#[derive(Default)]
struct Presets {
    mutes: Vec<QuickMute>,
    purges: Vec<QuickPurge>,
}

type Remembered = (Arc<Presets>, Instant);

#[derive(Default)]
pub struct QuickActions {
    /// Every reaction asks for these, and most members have none.
    presets: Mutex<HashMap<(GuildId, UserId), Remembered>>,
    /// Whose messages are being acted on, so two reactions don't do the same.
    busy: Busy<(QuickAction, GuildId, UserId)>,
}

impl App {
    async fn presets(&self, guild_id: GuildId, user_id: UserId) -> Result<Arc<Presets>, Failure> {
        let key = (guild_id, user_id);
        let known = &self.quick_actions.presets;
        let now = Instant::now();
        {
            let known = known.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some((presets, _)) = known.get(&key).filter(|(_, ends)| *ends > now) {
                return Ok(Arc::clone(presets));
            }
        }
        let presets = Arc::new(self.read_presets(guild_id, user_id).await?);
        let mut known = known.lock().unwrap_or_else(PoisonError::into_inner);
        if known.len() >= MAX_REMEMBERED {
            known.retain(|_, (_, ends)| *ends > now);
        }
        if known.len() >= MAX_REMEMBERED {
            known.clear();
        }
        known.insert(key, (Arc::clone(&presets), now + REMEMBERED));
        Ok(presets)
    }

    async fn read_presets(&self, guild_id: GuildId, user_id: UserId) -> Result<Presets, Failure> {
        let mut connection = self.database.get().await?;
        Ok(Presets {
            mutes: queries::mutes(&mut connection, guild_id, user_id).await?,
            purges: queries::purges(&mut connection, guild_id, user_id).await?,
        })
    }

    fn forget_presets(&self, guild_id: GuildId, user_id: UserId) {
        let known = self.quick_actions.presets.lock();
        let mut known = known.unwrap_or_else(PoisonError::into_inner);
        known.remove(&(guild_id, user_id));
    }
}

/// Whether a member may set up and use quick actions of a kind.
fn may_use(cache: &Cache, guild_id: GuildId, member: &Member, access: &QuickActionAccess) -> bool {
    let allowed = &access.allowed_roles;
    let permissions = cache.permissions(guild_id, member);
    // Everyone has the role with the server's own ID.
    permissions.contains(Permissions::ADMINISTRATOR)
        || names(allowed, guild_id)
        || member.roles.iter().any(|id| names(allowed, *id))
}

/// Whether quick actions of a kind work in a channel.
fn works_in(
    cache: &Cache,
    guild_id: GuildId,
    channel: &Channel,
    access: &QuickActionAccess,
) -> bool {
    // A thread also counts as its channel and that channel's category.
    let parent = channel.parent_id;
    let parents = parent.filter(|_| channel.is_thread());
    let category = parents.and_then(|id| cache.channel(guild_id, id)?.parent_id);
    let ids = [Some(channel.id), parent, category];
    let is_about = |id: &str| ids.iter().flatten().any(|own| id.parse() == Ok(*own));

    let scopes = &access.channel_scopes;
    let mut found = scopes.iter().filter(|scope| is_about(&scope.channel_id));
    if found.any(|scope| scope.r#type == ScopeKind::Exclude) {
        return false;
    }
    let mut included = scopes
        .iter()
        .filter(|scope| scope.r#type == ScopeKind::Include)
        .peekable();
    included.peek().is_none() || included.any(|scope| is_about(&scope.channel_id))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn works_only_where_it_should() {
        let cache = Cache::new();
        let guild = json!({
            "id": "1", "name": "Paints", "owner_id": "5", "roles": [], "members": [],
            "channels": [
                { "id": "10", "type": 4, "name": "category" },
                { "id": "11", "type": 0, "name": "general", "parent_id": "10" },
                { "id": "12", "type": 0, "name": "other" },
            ],
            "threads": [{ "id": "13", "type": 11, "name": "thread", "parent_id": "11" }],
        });
        cache.apply("GUILD_CREATE", &guild.to_string()).unwrap();
        let works = |channel: &str, scopes: &[(&str, &str)]| {
            let scopes: Vec<_> = scopes
                .iter()
                .map(|(id, kind)| json!({ "channel_id": id, "type": kind }))
                .collect();
            let access = json!({
                "allowed_roles": [], "channel_scopes": scopes,
                "require_discord_permissions": false,
            });
            let access = serde_json::from_value(access).unwrap();
            let guild_id = "1".parse().unwrap();
            let channel = cache.channel(guild_id, channel.parse().unwrap()).unwrap();
            works_in(&cache, guild_id, &channel, &access)
        };
        assert!(works("13", &[]));
        assert!(works("13", &[("10", "Include")]));
        assert!(!works("12", &[("10", "Include")]));
        assert!(works("12", &[("10", "Exclude")]));
        assert!(!works("13", &[("10", "Include"), ("11", "Exclude")]));
    }
}
