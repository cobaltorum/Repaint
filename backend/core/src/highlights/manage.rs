//! What members change about their own highlights.

use std::sync::Arc;

use repaint_config::tiers::Limit;
use repaint_pattern::Pattern;
use repaint_responses::Object;
use repaint_text::length;

use super::{MATCHING, Own, Scope, queries};
use crate::{
    app::App,
    cache::member::User,
    handling::{Failure, Reply},
    ids::{ChannelId, GuildId, UserId},
    settings::GuildSettings,
    text::shorten,
    variables::object,
};

pub const MAX_PATTERN_LENGTH: usize = 512;

/// The most characters of each list.
const MAX_LIST: usize = 1_024;

/// A change to someone's own highlights. What they named may not exist.
pub enum Change {
    AddPattern(Option<String>),
    RemovePattern(Option<String>),
    ClearPatterns,
    AddChannel(Option<ChannelId>, Option<Scope>),
    RemoveChannel(Option<ChannelId>),
    ClearChannels,
    Block(Option<Arc<User>>),
    Unblock(Option<Arc<User>>),
    ClearBlocked,
    List,
    Clear,
}

fn list(items: impl Iterator<Item = String>) -> String {
    let items: Vec<_> = items.collect();
    if items.is_empty() {
        return "None".to_owned();
    }
    shorten(&items.join("\n"), MAX_LIST)
}

fn scope_name(scope: Scope) -> &'static str {
    match scope {
        Scope::Include => "Included",
        Scope::Exclude => "Excluded",
    }
}

impl App {
    pub async fn change_highlights(
        &self,
        settings: &GuildSettings,
        user_id: UserId,
        change: Change,
    ) -> Result<Reply, Failure> {
        let guild_id = settings.id;
        let nothing = Object::new;
        let answer =
            |name: &str, variables| settings.reply(&format!("highlights.{name}"), variables);
        if !settings.data.highlights.enabled {
            return answer("unavailable", nothing());
        }
        let mut connection = self.database.get().await?;
        let connection = &mut connection;
        let mut own = queries::own(connection, guild_id, user_id).await?;

        let reply = match change {
            Change::AddPattern(pattern) | Change::RemovePattern(pattern)
                if pattern.as_deref().is_none_or(is_wrong_length) =>
            {
                return answer("pattern_length", nothing());
            }
            Change::AddPattern(pattern) => {
                let pattern = pattern.unwrap_or_default();
                let variables = object!({ "highlight_pattern": pattern });
                if Pattern::new(&pattern, MATCHING).is_err() {
                    return answer("pattern_invalid", variables);
                }
                let own_limit = settings.data.highlights.max_patterns;
                let most = settings.clamp(Limit::HighlightPatterns, own_limit);
                if own.patterns.len() as i64 >= most {
                    return answer("pattern_limit", object!({ "maximum_patterns": most }));
                }
                if own.patterns.contains(&pattern) {
                    return answer("pattern_exists", variables);
                }
                own.patterns.push(pattern);
                queries::set_patterns(connection, guild_id, user_id, &own.patterns).await?;
                answer("pattern_added", variables)
            }
            Change::RemovePattern(pattern) => {
                let pattern = pattern.unwrap_or_default();
                let variables = object!({ "highlight_pattern": pattern });
                if !own.patterns.contains(&pattern) {
                    return answer("pattern_missing", variables);
                }
                own.patterns.retain(|known| *known != pattern);
                queries::set_patterns(connection, guild_id, user_id, &own.patterns).await?;
                answer("pattern_removed", variables)
            }
            Change::ClearPatterns => {
                let count = own.patterns.len();
                if count == 0 {
                    return answer("patterns_empty", nothing());
                }
                queries::set_patterns(connection, guild_id, user_id, &[]).await?;
                answer("patterns_cleared", object!({ "pattern_count": count }))
            }
            Change::AddChannel(None, _) | Change::RemoveChannel(None) => {
                return answer("channel_not_found", nothing());
            }
            Change::AddChannel(Some(id), scope) => {
                let Some(scope) = scope else {
                    return answer("channel_type_required", nothing());
                };
                if let Some(known) = own.scope_of(id) {
                    return answer("channel_exists", self.scoped(guild_id, id, known));
                }
                queries::add_channel(connection, guild_id, user_id, id, scope).await?;
                answer("channel_added", self.scoped(guild_id, id, scope))
            }
            Change::RemoveChannel(Some(id)) => {
                let Some(known) = own.scope_of(id) else {
                    let variables = self.scoped(guild_id, id, Scope::Exclude);
                    return answer("channel_missing", variables);
                };
                queries::remove_channels(connection, guild_id, user_id, Some(id)).await?;
                answer("channel_removed", self.scoped(guild_id, id, known))
            }
            Change::ClearChannels => {
                let count = own.channels.len();
                if count == 0 {
                    return answer("channels_empty", nothing());
                }
                queries::remove_channels(connection, guild_id, user_id, None).await?;
                answer("channels_cleared", object!({ "channel_count": count }))
            }
            Change::Block(None) | Change::Unblock(None) => {
                return answer("user_not_found", nothing());
            }
            Change::Block(Some(user)) => {
                let (id, variables) = (user.id.to_string(), describe(&user));
                if user.id == user_id {
                    return answer("user_self", variables);
                }
                if own.blocked.contains(&id) {
                    return answer("user_exists", variables);
                }
                own.blocked.push(id);
                queries::set_blocked(connection, guild_id, user_id, &own.blocked).await?;
                answer("user_added", variables)
            }
            Change::Unblock(Some(user)) => {
                let (id, variables) = (user.id.to_string(), describe(&user));
                if !own.blocked.contains(&id) {
                    return answer("user_missing", variables);
                }
                own.blocked.retain(|known| *known != id);
                queries::set_blocked(connection, guild_id, user_id, &own.blocked).await?;
                answer("user_removed", variables)
            }
            Change::ClearBlocked => {
                let count = own.blocked.len();
                if count == 0 {
                    return answer("users_empty", nothing());
                }
                queries::set_blocked(connection, guild_id, user_id, &[]).await?;
                answer("users_cleared", object!({ "user_count": count }))
            }
            Change::List | Change::Clear if own.is_empty() => return answer("empty", nothing()),
            Change::List => return answer("list", own.listed()),
            Change::Clear => {
                queries::clear(connection, guild_id, user_id).await?;
                answer("cleared", nothing())
            }
        };
        self.highlights.guilds.forget(guild_id);
        reply
    }

    fn scoped(&self, guild_id: GuildId, id: ChannelId, scope: Scope) -> Object {
        let channel = self.cache.channel(guild_id, id);
        let name = channel.as_ref().and_then(|channel| channel.name.as_deref());
        object!({
            "channel_id": id,
            "channel_name": name.unwrap_or("Unknown Channel"),
            "channel_mention": format!("<#{id}>"),
            "scope_type": scope_name(scope),
        })
    }
}

fn is_wrong_length(pattern: &str) -> bool {
    pattern.is_empty() || length(pattern) > MAX_PATTERN_LENGTH
}

fn describe(user: &User) -> Object {
    object!({
        "user_id": user.id,
        "user_username": user.username,
        "user_display_name": user.display_name(),
        "user_mention": format!("<@{}>", user.id),
    })
}

impl Own {
    fn is_empty(&self) -> bool {
        self.patterns.is_empty() && self.channels.is_empty() && self.blocked.is_empty()
    }

    fn scope_of(&self, id: ChannelId) -> Option<Scope> {
        let mut channels = self.channels.iter();
        let found = channels.find(|(channel, _)| channel.parse() == Ok(id));
        found.map(|(_, scope)| *scope)
    }

    fn listed(&self) -> Object {
        let in_scope = |wanted: Scope| {
            let channels = self
                .channels
                .iter()
                .filter(move |(_, scope)| *scope == wanted);
            channels.map(|(id, _)| format!("<#{id}>"))
        };
        object!({
            "pattern_count": self.patterns.len(),
            "patterns": list(self.patterns.iter().map(|pattern| format!("`{pattern}`"))),
            "included_channel_count": in_scope(Scope::Include).count(),
            "included_channels": list(in_scope(Scope::Include)),
            "excluded_channel_count": in_scope(Scope::Exclude).count(),
            "excluded_channels": list(in_scope(Scope::Exclude)),
            "blacklisted_user_count": self.blocked.len(),
            "blacklisted_users": list(self.blocked.iter().map(|id| format!("<@{id}>"))),
        })
    }
}
