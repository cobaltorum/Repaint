use twilight_model::guild::Permissions;

use crate::{
    handling::Command,
    infractions::{ask_for_list, punish_typed_list},
};

pub const MASS_BAN: Command = Command {
    name: "massban",
    description: "Ban up to 10 users at once, each with their own length and reason.",
    category: "Moderation",
    examples: &["@member 7d Harassment\n123456789012345678 Raiding"],
    permissions: Some(Permissions::BAN_MEMBERS),
    message_usage: Some("<users> [expiration] [reason]"),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(ask_for_list(app, interaction, settings, "massban"))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed_list(
            app, message, arguments, settings, "massban",
        ))
    }),
    ..Command::BASE
};
