use repaint_database::tables::InfractionAction;
use twilight_model::guild::Permissions;

use crate::lib::{
    handling::Command,
    infractions::forms::{LIFT_FLAGS, options, punish_picked, punish_typed},
};

pub const UNMUTE: Command = Command {
    name: "unmute",
    description: "Remove a member's active mute.",
    category: "Moderation",
    examples: &["@member Appeal accepted"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(|| {
        options(
            "The member whose mute should be removed.",
            None,
            "The reason for removing the mute.",
            false,
        )
    }),
    flags: LIFT_FLAGS,
    on_interaction: |app, interaction, settings| {
        Box::pin(punish_picked(
            app,
            interaction,
            settings,
            InfractionAction::Unmute,
        ))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed(
            app,
            message,
            arguments,
            settings,
            InfractionAction::Unmute,
        ))
    }),
    ..Command::BASE
};
