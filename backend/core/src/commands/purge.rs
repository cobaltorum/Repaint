use std::sync::Arc;

use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    arguments::{parse_channel_id, parse_user_id},
    lib::{
        handling::{Asker, Command, Failure, Flag, Reply},
        purge::{MAX_PURGE_COUNT, PurgeOrder},
        settings::GuildSettings,
        variables::object,
    },
};

const USER: Flag = Flag::value(&["user", "u"]);
const CHANNEL: Flag = Flag::value(&["channel", "c"]);

pub const PURGE: Command = Command {
    name: "purge",
    description: "Delete up to 1,000 messages. With a user and no channel, it deletes theirs in \
                  up to 10 channels.",
    examples: &[
        "25",
        "50 --user @member --channel #general",
        "1000 --user @member",
    ],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(options),
    flags: &[USER, CHANNEL],
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let count = interaction.integer("count").and_then(check_count);
            let Some(count) = count else {
                return refuse(settings, "invalid_count");
            };
            let user_id = interaction.picked("user");
            let channel_id = interaction.picked("channel");
            // With a user and no channel, it covers the whole server.
            let here = interaction.channel_id.filter(|_| user_id.is_none());
            let channel_id = channel_id.or(here);
            if channel_id.is_none() && user_id.is_none() {
                return refuse(settings, "invalid_channel");
            }
            let order = PurgeOrder {
                count,
                channel_id,
                user_id,
                before_id: interaction.id.cast(),
                from_id: None,
                executor: Arc::clone(&interaction.member),
                settings: Arc::clone(settings),
            };
            app.start_purge(order, Asker::Interaction(interaction))
                .await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(executor) = &message.member else {
                return Ok(Reply::none());
            };
            let count = arguments.number().filter(|count| count.fract() == 0.0);
            let count = count.and_then(|count| check_count(count as i64));
            let Some(count) = count else {
                return refuse(settings, "invalid_count");
            };
            let user = arguments.value(USER.keys);
            let user_id = user.and_then(parse_user_id);
            if user.is_some() && user_id.is_none() {
                return refuse(settings, "invalid_user");
            }
            let channel_id = match arguments.value(CHANNEL.keys) {
                Some(channel) => match parse_channel_id(channel) {
                    Some(id) => Some(id),
                    None => return refuse(settings, "invalid_channel"),
                },
                None => Some(message.channel_id).filter(|_| user_id.is_none()),
            };
            if !arguments.is_finished() {
                return refuse(settings, "invalid_arguments");
            }
            let order = PurgeOrder {
                count,
                channel_id,
                user_id,
                before_id: message.id,
                from_id: None,
                executor: Arc::clone(executor),
                settings: Arc::clone(settings),
            };
            app.start_purge(order, Asker::Message(message)).await
        })
    }),
    ..Command::BASE
};

fn options() -> Value {
    json!([
        {
            "name": "count",
            "description": "The number of matching messages to delete, from 1 to 1,000.",
            "type": 4,
            "required": true,
            "min_value": 1,
            "max_value": MAX_PURGE_COUNT,
        },
        {
            "name": "user",
            "description":
                "Only delete messages from this user, in up to 10 channels unless one is chosen.",
            "type": 6,
        },
        {
            "name": "channel",
            "description":
                "The channel to purge. Defaults to this one, or up to 10 channels with a user.",
            "type": 7,
            "channel_types": [0, 5, 10, 11, 12],
        },
    ])
}

fn check_count(count: i64) -> Option<usize> {
    let count = usize::try_from(count).ok()?;
    (1..=MAX_PURGE_COUNT).contains(&count).then_some(count)
}

fn refuse(settings: &GuildSettings, why: &str) -> Result<Reply, Failure> {
    settings.reply(&format!("purge.{why}"), object!({}))
}

pub const PURGE_FROM_HERE: Command = Command {
    name: "Purge From Here",
    description: "Delete a message and everything after it, up to 100 messages.",
    category: "Moderation",
    permissions: Some(Permissions::MANAGE_MESSAGES),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let (Some(message), Some(channel_id)) =
                (interaction.target_message(), interaction.channel_id)
            else {
                return Ok(Reply::none());
            };
            let order = PurgeOrder::from_message(
                settings,
                &interaction.member,
                channel_id,
                message.id,
                interaction.id.cast(),
                None,
            );
            app.ask_to_purge_from(&order).await
        })
    },
    ..Command::BASE
};

pub const PURGE_USER_FROM_HERE: Command = Command {
    name: "Purge User From Here",
    description: "Delete a message and everything its author sent after it, up to 100 messages.",
    category: "Moderation",
    permissions: Some(Permissions::MANAGE_MESSAGES),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let (Some(message), Some(channel_id)) =
                (interaction.target_message(), interaction.channel_id)
            else {
                return Ok(Reply::none());
            };
            let order = PurgeOrder::from_message(
                settings,
                &interaction.member,
                channel_id,
                message.id,
                interaction.id.cast(),
                Some(message.author.id),
            );
            app.ask_to_purge_from(&order).await
        })
    },
    ..Command::BASE
};
