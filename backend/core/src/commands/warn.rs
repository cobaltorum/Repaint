use repaint_database::tables::InfractionAction;
use twilight_model::guild::Permissions;

use crate::lib::{
    handling::Command,
    infractions::forms::{PUNISHMENT_FLAGS, options, punish_picked, punish_typed},
};

pub const WARN: Command = Command {
    name: "warn",
    description: "Record a warning for a user.",
    category: "Moderation",
    examples: &["@member Please keep the chat on topic"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        options(
            "The target user to warn.",
            Some("The expiration time for the warning (e.g., '7d' for 7 days)."),
            "The reason for the warning.",
            true,
        )
    }),
    flags: PUNISHMENT_FLAGS,
    on_interaction: |app, interaction, settings| {
        Box::pin(punish_picked(
            app,
            interaction,
            settings,
            InfractionAction::Warn,
        ))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed(
            app,
            message,
            arguments,
            settings,
            InfractionAction::Warn,
        ))
    }),
    ..Command::BASE
};
