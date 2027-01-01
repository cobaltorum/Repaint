use std::sync::Arc;

use serde_json::{Value, json};
use twilight_model::{guild::Permissions, id::Id};

use crate::{
    arguments::{parse_channel_id, parse_user_id},
    lib::{
        handling::{Command, Flag, Reply},
        search::{MAX_SEARCH_CHANNELS, MAX_SEARCH_COUNT, MAX_SEARCH_USERS, Search},
        utils::MessageId,
        variables::object,
    },
};

const BEFORE: Flag = Flag::value(&["before", "b"]);
const AFTER: Flag = Flag::value(&["after", "a"]);
const USERS: Flag = Flag {
    accepts: Some(|text| parse_user_id(text).is_some()),
    ..Flag::value(&["user", "u"])
};
const CHANNELS: Flag = Flag {
    accepts: Some(|text| parse_channel_id(text).is_some()),
    ..Flag::value(&["channel", "c"])
};

pub const SEARCH_MESSAGES: Command = Command {
    name: "search-messages",
    description: "Search users' stored messages as a transcript and text file.",
    examples: &[
        "50 @member",
        "100 @member -u @second @third -c #general #off-topic",
        "200 @member --before 123456789012345678",
    ],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(options),
    flags: &[BEFORE, AFTER, USERS, CHANNELS],
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let refuse = |why: &str| settings.reply(&format!("search_messages.{why}"), object!({}));
            let bounds = bounds(interaction.text("before"), interaction.text("after"));
            let Some((before_id, after_id)) = bounds else {
                return refuse("invalid_message");
            };

            let users = names("user", MAX_SEARCH_USERS);
            let channels = names("channel", MAX_SEARCH_CHANNELS);
            let search = Search {
                user_ids: unique(users.filter_map(|name| interaction.picked(&name))),
                count: interaction.integer("count").unwrap_or_default(),
                channel_ids: unique(channels.filter_map(|name| interaction.picked(&name))),
                before_id: before_id.unwrap_or(interaction.id.cast()),
                after_id,
                executor: Arc::clone(&interaction.member),
            };

            app.search_messages(settings, search).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let refuse = |why: &str| settings.reply(&format!("search_messages.{why}"), object!({}));
            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };
            let Some(count) = arguments.number() else {
                return refuse("invalid_count");
            };
            let Some(user_id) = arguments.word().as_deref().and_then(parse_user_id) else {
                return refuse("invalid_user");
            };

            let bounds = bounds(arguments.value(BEFORE.keys), arguments.value(AFTER.keys));
            let Some((before_id, after_id)) = bounds else {
                return refuse("invalid_message");
            };
            if !arguments.is_finished() {
                return refuse("invalid_arguments");
            }

            let others = arguments.values(USERS.keys).into_iter();
            let users = [user_id]
                .into_iter()
                .chain(others.filter_map(parse_user_id));
            let channels = arguments.values(CHANNELS.keys).into_iter();
            let search = Search {
                user_ids: unique(users),
                // One with a fraction isn't a count, so it's refused like 0.
                count: if count.fract() == 0.0 {
                    count as i64
                } else {
                    0
                },
                channel_ids: unique(channels.filter_map(parse_channel_id)),
                before_id: before_id.unwrap_or(message.id),
                after_id,
                executor: Arc::clone(executor),
            };

            app.search_messages(settings, search).await
        })
    }),
    ..Command::BASE
};

fn options() -> Value {
    let mut options = vec![
        json!({
            "name": "count",
            "description": "The number of messages to find, from 1 to 500.",
            "type": 4,
            "required": true,
            "min_value": 1,
            "max_value": MAX_SEARCH_COUNT,
        }),
        json!({
            "name": "user",
            "description": "The user whose messages to search.",
            "type": 6,
            "required": true,
        }),
    ];

    options.extend(names("user", MAX_SEARCH_USERS).skip(1).map(|name| {
        json!({
            "name": name,
            "description": "Another user whose messages to include.",
            "type": 6,
        })
    }));
    options.extend(names("channel", MAX_SEARCH_CHANNELS).map(|name| {
        let description = if name == "channel" {
            "Only search this channel. Defaults to every channel you can read."
        } else {
            "Another channel to search."
        };
        json!({
            "name": name,
            "description": description,
            "type": 7,
            "channel_types": [0, 5, 2, 13, 10, 11, 12],
        })
    }));
    options.extend(["before", "after"].map(|name| {
        let which = if name == "before" { "older" } else { "newer" };
        json!({
            "name": name,
            "description": format!("A message ID or link. Only {which} messages are included."),
            "type": 3,
            "max_length": 200,
        })
    }));

    Value::Array(options)
}

/// Gets the names of options that can be given several times, such as `user` and `user-2`.
fn names(name: &str, count: usize) -> impl Iterator<Item = String> {
    (1..=count).map(move |number| match number {
        1 => name.to_owned(),
        _ => format!("{name}-{number}"),
    })
}

fn unique<Kind>(ids: impl Iterator<Item = Id<Kind>>) -> Vec<Id<Kind>> {
    let mut unique = Vec::new();
    for id in ids {
        if !unique.contains(&id) {
            unique.push(id);
        }
    }
    unique
}

/// Reads which messages to stay between, or gets none when one can't be read.
fn bounds(
    before: Option<&str>,
    after: Option<&str>,
) -> Option<(Option<MessageId>, Option<MessageId>)> {
    let read = |text: Option<&str>| match text {
        Some(text) => message_id(text).map(Some),
        None => Some(None),
    };
    Some((read(before)?, read(after)?))
}

/// Reads a message's ID or link.
fn message_id(text: &str) -> Option<MessageId> {
    let is_id = |text: &str| {
        (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
    };
    let text = repaint_text::trim(text);
    if is_id(text) {
        return text.parse().ok();
    }

    let link = text.strip_prefix("https://").unwrap_or(text);
    let hosts = ["ptb.", "canary."];
    let link = hosts
        .iter()
        .find_map(|host| link.strip_prefix(host))
        .unwrap_or(link);
    let link = link
        .strip_prefix("discord.com/channels/")
        .or_else(|| link.strip_prefix("discordapp.com/channels/"))?;
    let parts: Vec<_> = link.split('/').collect();
    let [guild, channel, message] = *parts else {
        return None;
    };

    let is_link = (guild == "@me" || is_id(guild)) && is_id(channel) && is_id(message);

    is_link.then(|| message.parse().ok()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ids_and_links() {
        let id = MessageId::new(300_000_000_000_000_001);
        let link = "discord.com/channels/100000000000000001/200000000000000002/300000000000000001";
        assert_eq!(message_id(" 300000000000000001 "), Some(id));
        assert_eq!(message_id(link), Some(id));
        assert_eq!(message_id(&format!("https://ptb.{link}")), Some(id));

        for text in [
            "12",
            "https://a.example",
            &format!("http://{link}"),
            &format!("{link}/1"),
        ] {
            assert_eq!(message_id(text), None, "{text}");
        }
    }
}
