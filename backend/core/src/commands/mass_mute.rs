use twilight_model::guild::Permissions;

use crate::{
    handling::Command,
    infractions::{ask_for_list, punish_typed_list},
};

pub const MASS_MUTE: Command = Command {
    name: "massmute",
    description: "Mute up to 10 members at once, each with their own length and reason.",
    category: "Moderation",
    examples: &["@member 1h Spamming\n@member @member 1d Harassment"],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    message_usage: Some("<users> [expiration] [reason]"),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(ask_for_list(app, interaction, settings, "massmute"))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed_list(
            app, message, arguments, settings, "massmute",
        ))
    }),
    ..Command::BASE
};
