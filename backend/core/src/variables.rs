//! What messages can say about people.

use jiff::Timestamp;
use repaint_responses::Object;
use serde_json::{Value, json};

use crate::{
    cache::{
        Cache,
        member::{Member, User},
    },
    discord::Ban,
    ids::{GuildId, created_at},
    images,
};

/// Makes a message's variables, written like JSON.
macro_rules! object {
    ($($json:tt)+) => {
        match serde_json::json!($($json)+) {
            serde_json::Value::Object(object) => object,
            _ => repaint_responses::Object::new(),
        }
    };
}
pub(crate) use object;

/// Describes a member. Every name starts with `prefix`, such as `executor`.
pub fn member_variables(prefix: &str, cache: &Cache, guild_id: GuildId, member: &Member) -> Object {
    let role = cache.highest_role(guild_id, member);
    let role = role.as_deref();
    let until = member.communication_disabled_until.map(time);

    let own = json!({
        "display_name": member.display_name(),
        "avatar_url": images::member_avatar(guild_id, member),
        "banner_url": images::member_banner(guild_id, member),
        "nickname": member.nick,
        "joined_at": member.joined_at.map(time).map(iso),
        "joined_timestamp": member.joined_at.map(time).map(seconds),
        "highest_role_id": role.map(|role| role.id),
        "highest_role_name": role.map(|role| &role.name),
        "highest_role_position": role.map(|role| role.position),
        "highest_role_color": role.map(|role| role.colors.primary),
        "highest_role_hex_color": role.map(|role| format!("#{:06X}", role.colors.primary)),
        "role_count": member.roles.len(),
        "communication_disabled_until": until.map(iso),
        "communication_disabled_timestamp": until.map(seconds),
        "is_timed_out": until.is_some_and(|until| until > Timestamp::now()),
        "premium_since": member.premium_since.map(time).map(iso),
    });
    let mut variables = user_variables(prefix, &member.user);
    add(&mut variables, prefix, own);
    variables
}

/// Describes someone who may not be in the server, where a member could be too.
pub fn person_variables(prefix: &str, user: &User) -> Object {
    let own = json!({
        "display_name": user.display_name(),
        "avatar_url": images::avatar(user),
        "banner_url": null,
        "nickname": null,
        "joined_at": null,
        "joined_timestamp": null,
        "highest_role_id": null,
        "highest_role_name": null,
        "highest_role_position": null,
        "highest_role_color": null,
        "highest_role_hex_color": null,
        "role_count": 0,
        "communication_disabled_until": null,
        "communication_disabled_timestamp": null,
        "is_timed_out": false,
        "premium_since": null,
    });
    let mut variables = user_variables(prefix, user);
    add(&mut variables, prefix, own);
    variables
}

/// Describes an account.
pub fn user_variables(prefix: &str, user: &User) -> Object {
    let created = Timestamp::from_millisecond(created_at(user.id)).unwrap_or_default();
    let own = json!({
        "id": user.id,
        "username": user.username,
        "global_display_name": user.display_name(),
        "discriminator": user.discriminator(),
        "tag": user.tag(),
        "mention": format!("<@{}>", user.id),
        "global_avatar_url": images::avatar(user),
        "global_banner_url": images::user_banner(user),
        "account_created_at": iso(created),
        "account_created_timestamp": seconds(created),
        "is_bot": user.bot,
    });
    let mut variables = Object::new();
    add(&mut variables, prefix, own);
    variables
}

/// Describes what the target of the user info command is in the server.
pub fn user_info_variables(
    cache: &Cache,
    guild_id: GuildId,
    member: Option<&Member>,
    ban: Option<&Ban>,
) -> Object {
    let role = member.and_then(|member| cache.highest_role(guild_id, member));
    let joined = member.and_then(|member| member.joined_at).map(time);
    let until = member
        .and_then(|member| member.communication_disabled_until)
        .map(time)
        .filter(|until| *until > Timestamp::now());

    let own = json!({
        "is_member": member.is_some(),
        "member_display_name": member.map(Member::display_name),
        "member_nickname": member.and_then(|member| member.nick.as_deref()),
        "member_avatar_url": member.map(|member| images::member_avatar(guild_id, member)),
        "member_banner_url": member.and_then(|member| images::member_banner(guild_id, member)),
        "member_joined_at": joined.map(iso),
        "member_joined_timestamp": joined.map(seconds),
        "member_highest_role_id": role.as_ref().map(|role| role.id),
        "member_highest_role_name": role.as_ref().map(|role| &role.name),
        "member_role_count": member.map(|member| member.roles.len()),
        "member_timeout_expires_at": until.map(iso),
        "member_timeout_expires_timestamp": until.map(seconds),
        "member_is_timed_out": until.is_some(),
        "is_banned": ban.is_some(),
        "ban_reason": ban.and_then(|ban| ban.reason.as_deref()),
    });
    let mut variables = Object::new();
    add(&mut variables, "target", own);
    variables
}

/// Renames variables, such as `user_name` to `args.member.name`.
pub fn with_prefix(variables: Object, old: &str, new: &str) -> Object {
    let variables = variables.into_iter();
    variables
        .map(|(name, value)| {
            let name = name.strip_prefix(old).unwrap_or(&name);
            (format!("{new}{name}"), value)
        })
        .collect()
}

fn add(variables: &mut Object, prefix: &str, own: Value) {
    if let Value::Object(own) = own {
        variables.extend(
            own.into_iter()
                .map(|(name, value)| (format!("{prefix}_{name}"), value)),
        );
    }
}

/// Reads a time from Discord.
pub fn time(time: twilight_model::util::Timestamp) -> Timestamp {
    Timestamp::from_microsecond(time.as_micros()).unwrap_or_default()
}

/// Writes a time the way JavaScript does.
pub fn iso(time: Timestamp) -> String {
    time.strftime("%Y-%m-%dT%H:%M:%S.%3fZ").to_string()
}

/// Writes a time for text files, where Discord's own times don't show.
pub fn utc_date(time: Timestamp) -> String {
    time.strftime("%Y-%m-%d %H:%M UTC").to_string()
}

/// Gets the seconds since 1970, which Discord's own times are written with.
pub fn seconds(time: Timestamp) -> i64 {
    time.as_millisecond().div_euclid(1_000)
}
