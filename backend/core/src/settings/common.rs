//! The variables every message can use, about the server, the bot, and the time.

use std::time::{SystemTime, UNIX_EPOCH};

use repaint_responses::{Object, variable_group};
use repaint_service::log;
use serde_json::{Value, json};

use crate::{cache::Cache, ids::GuildId, images};

/// Adds the common variables when the message uses any of them.
pub fn add(
    variables: &mut Object,
    used: impl IntoIterator<Item = impl AsRef<str>>,
    cache: &Cache,
    guild_id: GuildId,
    key: &str,
) {
    let common = variable_group("common");
    let is_common = |name: &str| common.is_some_and(|common| common.contains_key(name));
    if used.into_iter().any(|name| is_common(name.as_ref())) {
        variables.extend(describe(cache, guild_id, key));
    }
}

/// Describes the server, the bot, and the time.
pub fn describe(cache: &Cache, guild_id: GuildId, key: &str) -> Object {
    let guild = cache.guild(guild_id);
    let guild = guild.as_deref();
    let now = SystemTime::now();

    let variables = json!({
        "response_key": key,
        "response_namespace": key.split('.').next(),
        "guild_id": guild_id.to_string(),
        "guild_name": guild.map(|guild| &guild.name),
        "guild_description": guild.and_then(|guild| guild.description.as_ref()),
        "guild_owner_id": guild.map(|guild| guild.owner_id.to_string()),
        "guild_icon_url": guild.and_then(images::guild_icon),
        "guild_banner_url": guild.and_then(images::guild_banner),
        // The TypeScript version reads a count that Discord doesn't send with its events, so
        // it's always empty there too.
        "guild_member_count": null,
        "guild_boost_count": guild.and_then(|guild| guild.premium_subscription_count),
        "guild_boost_level": guild.map(|guild| guild.premium_tier),
        "guild_locale": guild.map(|guild| &guild.preferred_locale),
        "guild_rules_channel_id": guild
            .and_then(|guild| guild.rules_channel_id)
            .map(|id| id.to_string()),
        "guild_system_channel_id": guild
            .and_then(|guild| guild.system_channel_id)
            .map(|id| id.to_string()),
        "current_timestamp": log::timestamp(now),
        "current_unix_timestamp": now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
        // These are filled in while a command runs.
        "command_usage": null,
        "command_help": null,
    });
    let Value::Object(mut variables) = variables else {
        return Object::new();
    };

    // Without these a message that names the bot fails to render, but nothing is sent before
    // Discord says who the bot is.
    if let Some(me) = cache.me() {
        let bot = &me.user;
        variables.insert("bot_id".to_owned(), bot.id.to_string().into());
        variables.insert("bot_username".to_owned(), (*bot.username).into());
        variables.insert("bot_display_name".to_owned(), bot.display_name().into());
        variables.insert("bot_mention".to_owned(), format!("<@{}>", bot.id).into());
        variables.insert("bot_avatar_url".to_owned(), images::avatar(bot).into());
        variables.insert("bot_banner_url".to_owned(), images::user_banner(bot).into());
    }
    variables
}
