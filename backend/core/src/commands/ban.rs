use repaint_database::tables::InfractionAction;
use twilight_model::guild::Permissions;

use crate::lib::{
    handling::Command,
    infractions::forms::{PUNISHMENT_FLAGS, options, punish_picked, punish_typed},
};

pub const BAN: Command = Command {
    name: "ban",
    description: "Ban a user from the server, even before they join.",
    category: "Moderation",
    examples: &[
        "@member 7d Repeated harassment",
        "123456789012345678 Raiding other servers",
    ],
    permissions: Some(Permissions::BAN_MEMBERS),
    options: Some(|| {
        options(
            "The user to ban. They don't need to be in the server.",
            Some("The ban duration, or a permanent expiration."),
            "The reason for the ban.",
            true,
        )
    }),
    flags: PUNISHMENT_FLAGS,
    on_interaction: |app, interaction, settings| {
        Box::pin(punish_picked(
            app,
            interaction,
            settings,
            InfractionAction::Ban,
        ))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed(
            app,
            message,
            arguments,
            settings,
            InfractionAction::Ban,
        ))
    }),
    ..Command::BASE
};
