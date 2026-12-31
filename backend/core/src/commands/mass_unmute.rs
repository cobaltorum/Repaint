use twilight_model::guild::Permissions;

use crate::{
    handling::Command,
    infractions::{ask_for_list, punish_typed_list},
};

pub const MASS_UNMUTE: Command = Command {
    name: "massunmute",
    description: "Unmute up to 10 members at once.",
    category: "Moderation",
    examples: &["@member @member Appeal accepted"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    message_usage: Some("<users> [reason]"),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(ask_for_list(app, interaction, settings, "massunmute"))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed_list(
            app,
            message,
            arguments,
            settings,
            "massunmute",
        ))
    }),
    ..Command::BASE
};
