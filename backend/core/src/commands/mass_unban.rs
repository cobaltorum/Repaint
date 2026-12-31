use twilight_model::guild::Permissions;

use crate::{
    handling::Command,
    infractions::{ask_for_list, punish_typed_list},
};

pub const MASS_UNBAN: Command = Command {
    name: "massunban",
    description: "Unban up to 10 users at once.",
    category: "Moderation",
    examples: &["123456789012345678 Appeal accepted"],
    permissions: Some(Permissions::BAN_MEMBERS),
    message_usage: Some("<users> [reason]"),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(ask_for_list(app, interaction, settings, "massunban"))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed_list(
            app,
            message,
            arguments,
            settings,
            "massunban",
        ))
    }),
    ..Command::BASE
};
