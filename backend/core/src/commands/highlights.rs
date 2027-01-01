use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        handling::{Command, Failure, IncomingMessage, Interaction, Reply},
        highlights::{Change, MAX_PATTERN_LENGTH, Scope},
        settings::GuildSettings,
    },
};

pub const HIGHLIGHTS: Command = Command {
    name: "highlights",
    description: "Manage your message highlight notifications.",
    examples: &[
        "pattern add hello",
        "channel add #general include",
        "user add @member",
        "list",
    ],
    permissions: Some(Permissions::MANAGE_MESSAGES),
    options: Some(options),
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    let pattern = |description: &str| {
        json!({
            "name": "pattern", "description": description, "type": 3, "required": true,
            "min_length": 1, "max_length": MAX_PATTERN_LENGTH,
        })
    };

    let channel = |description: &str| json!({ "name": "channel", "description": description, "type": 7, "required": true });
    let user = |description: &str| json!({ "name": "user", "description": description, "type": 6, "required": true });
    let scope = json!({
        "name": "type",
        "description": "Whether to include or exclude this location.",
        "type": 4,
        "required": true,
        "choices": [{ "name": "Include", "value": 0 }, { "name": "Exclude", "value": 1 }],
    });

    json!([
        {
            "name": "pattern", "description": "Manage your highlight patterns.", "type": 2,
            "options": [
                {
                    "name": "add", "description": "Add a case-insensitive regular expression.",
                    "type": 1, "options": [pattern("The regular expression to add.")],
                },
                {
                    "name": "remove", "description": "Remove a highlight pattern.",
                    "type": 1, "options": [pattern("The exact pattern to remove.")],
                },
                {
                    "name": "clear", "description": "Clear all of your highlight patterns.",
                    "type": 1,
                },
            ],
        },
        {
            "name": "channel", "description": "Manage where your highlights can trigger.",
            "type": 2,
            "options": [
                {
                    "name": "add",
                    "description": "Include or exclude a channel, thread, or category.",
                    "type": 1,
                    "options": [channel("The channel, thread, or category to scope."), scope],
                },
                {
                    "name": "remove", "description": "Remove a channel scope.",
                    "type": 1,
                    "options": [channel("The channel, thread, or category to remove.")],
                },
                {
                    "name": "clear",
                    "description": "Clear all of your highlight channel scopes.",
                    "type": 1,
                },
            ],
        },
        {
            "name": "user",
            "description": "Manage users blocked from triggering your highlights.",
            "type": 2,
            "options": [
                {
                    "name": "add",
                    "description": "Block a user from triggering your highlights.",
                    "type": 1, "options": [user("The user to block.")],
                },
                {
                    "name": "remove",
                    "description": "Allow a blocked user to trigger your highlights.",
                    "type": 1, "options": [user("The user to remove from your blacklist.")],
                },
                {
                    "name": "clear", "description": "Clear your highlight user blacklist.",
                    "type": 1,
                },
            ],
        },
        { "name": "list", "description": "List your current highlight settings.", "type": 1 },
        { "name": "clear", "description": "Clear all of your highlight settings.", "type": 1 },
    ])
}

async fn on_interaction(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let path: Vec<_> = interaction.subcommands.iter().map(String::as_str).collect();
    let pattern = || interaction.text("pattern").map(str::to_owned);
    let channel = || interaction.picked("channel");
    let user = || interaction.picked_user("user").cloned();
    let change = match path.as_slice() {
        ["pattern", "add"] => Change::AddPattern(pattern()),
        ["pattern", "remove"] => Change::RemovePattern(pattern()),
        ["pattern", "clear"] => Change::ClearPatterns,
        ["channel", "add"] => {
            let scope = interaction.integer("type");
            let scope = scope.and_then(|scope| i32::try_from(scope).ok());
            Change::AddChannel(channel(), scope.and_then(Scope::from_number))
        }
        ["channel", "remove"] => Change::RemoveChannel(channel()),
        ["channel", "clear"] => Change::ClearChannels,
        ["user", "add"] => Change::Block(user()),
        ["user", "remove"] => Change::Unblock(user()),
        ["user", "clear"] => Change::ClearBlocked,
        ["list"] => Change::List,
        ["clear"] => Change::Clear,
        _ => return Err(Failure::Other("the options can't be read".to_owned())),
    };

    app.change_highlights(settings, interaction.member.id(), change)
        .await
}

async fn on_message(
    app: &App,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    let group = arguments.word().unwrap_or_default().to_lowercase();
    let action = match group.as_str() {
        "pattern" | "channel" | "user" => arguments.word().unwrap_or_default().to_lowercase(),
        _ => String::new(),
    };
    let change = match (group.as_str(), action.as_str()) {
        ("pattern", "add") => Change::AddPattern(arguments.rest()),
        ("pattern", "remove") => Change::RemovePattern(arguments.rest()),
        ("pattern", "clear") => Change::ClearPatterns,
        ("channel", "add") => {
            let channel = arguments.channel(&app.discord).await?;
            let scope = arguments.word().unwrap_or_default().to_lowercase();
            let scope = match scope.as_str() {
                "include" => Some(Scope::Include),
                "exclude" => Some(Scope::Exclude),
                _ => None,
            };
            Change::AddChannel(channel.map(|channel| channel.id), scope)
        }
        ("channel", "remove") => {
            let channel = arguments.channel(&app.discord).await?;
            Change::RemoveChannel(channel.map(|channel| channel.id))
        }
        ("channel", "clear") => Change::ClearChannels,
        ("user", "add") => Change::Block(arguments.user(&app.discord).await?),
        ("user", "remove") => Change::Unblock(arguments.user(&app.discord).await?),
        ("user", "clear") => Change::ClearBlocked,
        ("list", _) => Change::List,
        ("clear", _) => Change::Clear,
        _ if !settings.data.highlights.enabled => Change::List,
        // Nothing says what can be typed, as with other commands.
        _ => return Ok(Reply::none()),
    };

    app.change_highlights(settings, message.author.id, change)
        .await
}
