use twilight_model::guild::Permissions;

use crate::{
    handling::Command,
    infractions::{ask_for_list, punish_typed_list},
};

pub const MASS_WARN: Command = Command {
    name: "masswarn",
    description: "Warn up to 10 members at once, each with their own reason.",
    category: "Moderation",
    examples: &["@member Spamming emotes\n@member @member 7d Advertising"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    message_usage: Some("<users> [expiration] [reason]"),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(ask_for_list(app, interaction, settings, "masswarn"))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed_list(
            app, message, arguments, settings, "masswarn",
        ))
    }),
    ..Command::BASE
};
