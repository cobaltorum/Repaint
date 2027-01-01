use twilight_model::guild::Permissions;

use crate::lib::{
    handling::{Command, Reply},
    infractions::open_form,
};

pub const PUNISH: Command = Command {
    name: "Punish",
    description: "Warn, mute, kick or ban a member.",
    category: "Moderation",
    // Discord asks for all of them, since the form can give any of these punishments.
    permissions: Some(
        Permissions::MODERATE_MEMBERS
            .union(Permissions::KICK_MEMBERS)
            .union(Permissions::BAN_MEMBERS),
    ),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let Some(target) = interaction.target_user() else {
                return Ok(Reply::none());
            };
            open_form(app, interaction, settings, target, None).await
        })
    },
    ..Command::BASE
};

pub const PUNISH_AUTHOR: Command = Command {
    name: "Punish Author",
    description: "Warn, mute, kick or ban a message's author, with a transcript as evidence.",
    category: "Moderation",
    // Discord asks for all of them, since the form can give any of these punishments.
    permissions: Some(
        Permissions::MODERATE_MEMBERS
            .union(Permissions::KICK_MEMBERS)
            .union(Permissions::BAN_MEMBERS),
    ),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let Some(message) = interaction.target_message() else {
                return Ok(Reply::none());
            };

            open_form(
                app,
                interaction,
                settings,
                &message.author,
                Some(message.id),
            )
            .await
        })
    },
    ..Command::BASE
};
