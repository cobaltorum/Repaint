use twilight_model::guild::Permissions;

use crate::lib::{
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

pub const MASS_KICK: Command = Command {
    name: "masskick",
    description: "Kick up to 10 members at once, each with their own reason.",
    category: "Moderation",
    examples: &["@member Spamming\n@member @member Advertising"],
    permissions: Some(Permissions::KICK_MEMBERS),
    message_usage: Some("<users> [reason]"),
    answers_itself: true,
    on_interaction: |app, interaction, settings| {
        Box::pin(ask_for_list(app, interaction, settings, "masskick"))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(punish_typed_list(
            app, message, arguments, settings, "masskick",
        ))
    }),
    ..Command::BASE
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
