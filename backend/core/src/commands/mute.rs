use repaint_database::tables::InfractionAction;
use twilight_model::guild::Permissions;

use crate::lib::{
    handling::Command,
    infractions::forms::{PUNISHMENT_FLAGS, options, punish_picked, punish_typed},
};

pub const MUTE: Command = Command {
    name: "mute",
    description: "Temporarily mute a member.",
    category: "Moderation",
    examples: &["@member 10m Spamming"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        options(
            "The member to mute.",
            Some("The mute duration, between 1 minute and 28 days."),
            "The reason for the mute.",
            true,
        )
    }),
    flags: PUNISHMENT_FLAGS,
    on_interaction: |app, interaction, settings| {
        Box::pin(punish_picked(
            app,
            interaction,
            settings,
            InfractionAction::Mute,
        ))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed(
            app,
            message,
            arguments,
            settings,
            InfractionAction::Mute,
        ))
    }),
    ..Command::BASE
};
