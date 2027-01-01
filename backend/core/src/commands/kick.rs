use repaint_database::tables::InfractionAction;
use twilight_model::guild::Permissions;

use crate::lib::{
    handling::Command,
    infractions::forms::{PUNISHMENT_FLAGS, options, punish_picked, punish_typed},
};

pub const KICK: Command = Command {
    name: "kick",
    description: "Remove a member from the server.",
    category: "Moderation",
    examples: &["@member Repeated harassment"],
    permissions: Some(Permissions::KICK_MEMBERS),
    options: Some(|| {
        options(
            "The member to kick.",
            None,
            "The reason for the kick.",
            true,
        )
    }),
    flags: PUNISHMENT_FLAGS,
    on_interaction: |app, interaction, settings| {
        Box::pin(punish_picked(
            app,
            interaction,
            settings,
            InfractionAction::Kick,
        ))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed(
            app,
            message,
            arguments,
            settings,
            InfractionAction::Kick,
        ))
    }),
    ..Command::BASE
};
