use std::cmp::Reverse;

use serde_json::json;

use crate::{
    app::App,
    cache::{channel::Channel, member::Member},
    commands,
    handling::{Command, Failure, Reply, message_prefix, usage},
    ids::ChannelId,
    settings::GuildSettings,
    variables::object,
};

/// The most one embed field holds.
const MAX_FIELD: usize = 1_024;

pub const HELP: Command = Command {
    name: "help",
    description: "View available commands, aliases, and usage examples.",
    examples: &["", "warn"],
    options: Some(|| {
        json!([{
            "name": "command",
            "description": "The command name or configured message alias.",
            "type": 3,
            "max_length": 100,
        }])
    }),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let name = interaction.text("command");
            help(
                app,
                settings,
                name,
                &interaction.member,
                interaction.channel_id,
            )
            .await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let Some(member) = &message.member else {
                return Ok(Reply::none());
            };
            let name = arguments.rest();
            help(
                app,
                settings,
                name.as_deref(),
                member,
                Some(message.channel_id),
            )
            .await
        })
    }),
    ..Command::BASE
};

async fn help(
    app: &App,
    settings: &GuildSettings,
    name: Option<&str>,
    member: &Member,
    channel_id: Option<ChannelId>,
) -> Result<Reply, Failure> {
    let channel = match channel_id {
        Some(id) => app.discord.channel(settings.id, id).await?,
        None => None,
    };
    let (Some(channel), Some(me)) = (channel, app.cache.me()) else {
        return settings.reply("help.not_found", object!({}));
    };
    let prefix = message_prefix(&settings.data, me.user.id);

    if let Some(name) = name.map(repaint_text::trim).filter(|name| !name.is_empty()) {
        let name = name.strip_prefix('/').unwrap_or(name).to_lowercase();
        let command = settings.find_typed(&name).or_else(|| {
            let mut commands = commands::ALL.iter().copied();
            commands.find(|command| command.name.to_lowercase() == name)
        });
        return match command {
            Some(command) if is_visible(app, settings, command, member, &channel).await? => {
                describe(settings, command, &prefix)
            }
            _ => settings.reply("help.not_found", object!({})),
        };
    }

    let mut visible = Vec::new();
    for command in commands::ALL {
        if is_visible(app, settings, command, member, &channel).await? {
            visible.push(*command);
        }
    }
    // Like a dictionary: capital letters only matter between names that are otherwise the same.
    visible.sort_by_key(|command| (command.name.to_lowercase(), Reverse(command.name)));

    let mut fields = Vec::new();
    for category in ["Moderation", "Utility", "Custom Commands"] {
        let mut names = String::new();
        for command in visible
            .iter()
            .filter(|command| command.category == category)
        {
            let name = format!("`{}`", command.name);
            if names.len() + name.len() + 2 > MAX_FIELD {
                let commands = std::mem::take(&mut names);
                fields.push(json!({ "name": category, "commands": commands }));
            }
            if !names.is_empty() {
                names.push_str(", ");
            }
            names.push_str(&name);
        }
        if !names.is_empty() {
            fields.push(json!({ "name": category, "commands": names }));
        }
    }

    let commands: Vec<_> = visible
        .iter()
        .map(|command| {
            json!({
                "name": command.name,
                "category": command.category,
                "description": command.description,
                "aliases": aliases(settings, command),
                "custom": false,
            })
        })
        .collect();
    settings.reply(
        "help.list",
        object!({
            "help_prefix": prefix,
            "help_categories": fields,
            "help_commands": commands,
        }),
    )
}

async fn is_visible(
    app: &App,
    settings: &GuildSettings,
    command: &Command,
    member: &Member,
    channel: &Channel,
) -> Result<bool, Failure> {
    Ok(settings.data.is_command_on(command.name)
        && app.may_use(settings, member, command).await?
        && app
            .refusal_in(settings, member, channel, command)
            .await?
            .is_none())
}

fn aliases(settings: &GuildSettings, command: &Command) -> String {
    match command.on_message {
        Some(_) => settings.aliases(command).join(", "),
        None => String::new(),
    }
}

fn describe(settings: &GuildSettings, command: &Command, prefix: &str) -> Result<Reply, Failure> {
    let slash = usage(command, &settings.data, prefix, false).join("\n");
    let examples = if command.menu().is_some() {
        slash.clone()
    } else {
        let prefix = if command.on_message.is_some() {
            prefix
        } else {
            "/"
        };
        let examples = command.examples.iter();
        let examples = examples.map(|example| format!("{prefix}{} {example}", command.name));
        let examples: Vec<_> = examples
            .map(|example| example.trim_end().to_owned())
            .collect();
        examples.join("\n")
    };

    settings.reply(
        "help.command",
        object!({
            "help_command": command.name,
            "help_description": command.description,
            "help_aliases": aliases(settings, command),
            "help_application_usage": slash,
            "help_message_usage": usage(command, &settings.data, prefix, true).join("\n"),
            "help_examples": examples,
            // Servers' own commands say more.
            "help_custom": false,
            "help_action": "",
            "help_reason": null,
            "help_duration": null,
        }),
    )
}
