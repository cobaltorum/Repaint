use repaint_database::tables::InfractionAction;
use twilight_model::guild::Permissions;

use crate::lib::{
    handling::Command,
    infractions::forms::{LIFT_FLAGS, options, punish_picked, punish_typed},
};

pub const UNBAN: Command = Command {
    name: "unban",
    description: "Remove a user's server ban.",
    category: "Moderation",
    examples: &["123456789012345678 Appeal accepted"],
    permissions: Some(Permissions::BAN_MEMBERS),
    options: Some(|| {
        options(
            "The user to unban.",
            None,
            "The reason for the unban.",
            false,
        )
    }),
    flags: LIFT_FLAGS,
    on_interaction: |app, interaction, settings| {
        Box::pin(punish_picked(
            app,
            interaction,
            settings,
            InfractionAction::Unban,
        ))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed(
            app,
            message,
            arguments,
            settings,
            InfractionAction::Unban,
        ))
    }),
    ..Command::BASE
};
