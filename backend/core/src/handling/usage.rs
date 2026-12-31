//! How commands are written, for the help command and the messages that explain one.

use repaint_config::{Guild, commands::Menu, infractions::InfractionKind};
use repaint_responses::Object;
use serde_json::{Value, json};
use tokio::task_local;

use super::{AnyCommand, Flag};
use crate::ids::UserId;

const SUBCOMMAND: u64 = 1;
const SUBCOMMAND_GROUP: u64 = 2;
const ATTACHMENT: u64 = 11;

task_local! {
    /// The command that's running, and whether it was typed as a message.
    pub(super) static RUNNING: (AnyCommand, bool);
}

/// Gets what comes before a command's name in a message.
pub fn message_prefix(settings: &Guild, bot_id: UserId) -> String {
    match settings.commands.prefixes.first() {
        Some(prefix) => prefix.clone(),
        None => format!("<@{bot_id}> "),
    }
}

/// Adds how the command that's running is written, and how to get help with it. Outside a command
/// both stay empty.
pub fn running_usage(variables: &mut Object, settings: &Guild, bot_id: UserId) {
    let Ok((command, is_typed)) = RUNNING.try_with(Clone::clone) else {
        return;
    };
    let prefix = message_prefix(settings, bot_id);
    let lines = usage(&command, settings, &prefix, is_typed).join("\n");
    let help = if is_typed {
        format!("{prefix}help {}", command.name())
    } else {
        format!("/help command:{}", command.name())
    };

    let lines = if lines.is_empty() {
        Value::Null
    } else {
        lines.into()
    };
    variables.insert("command_usage".to_owned(), lines);
    variables.insert("command_help".to_owned(), help.into());
}

/// Gets how a command is written, with one line for each of its subcommands. It's nothing when it
/// can't be used that way.
///
/// # Arguments
///
/// * `is_typed` - Whether it's typed as a message.
pub fn usage(command: &AnyCommand, settings: &Guild, prefix: &str, is_typed: bool) -> Vec<String> {
    let name = command.name();
    if is_typed {
        if !command.can_be_typed() {
            return Vec::new();
        }
        if name == "help" {
            return vec![format!("{prefix}help [command]")];
        }
        if let AnyCommand::BuiltIn(command) = command
            && let Some(usage) = command.message_usage
        {
            return vec![format!("{prefix}{name} {usage}")];
        }
    } else if let Some(menu) = command.menu() {
        let menu = match menu {
            Menu::User => "Member",
            Menu::Message => "Message",
        };
        return vec![format!("{menu} menu → Apps → {name}")];
    }

    let mut options = options(command, settings);
    if !is_typed {
        // A message's arguments stay in the order they're read in.
        put_required_first(&mut options);
    }
    let start = if is_typed { prefix } else { "/" };
    let mut lines = Vec::new();
    add_lines(
        command,
        &format!("{start}{name}"),
        &options,
        is_typed,
        &mut lines,
    );
    lines
}

/// Describes a command the way it's registered in one server, whose settings can make some of its
/// options required.
pub(super) fn guild_registration(command: &AnyCommand, settings: &Guild) -> Value {
    let mut registration = command.registration();
    if registration.get("options").is_some() {
        let mut options = options(command, settings);
        put_required_first(&mut options);
        registration["options"] = options.into();
    }
    registration
}

/// Gets a command's options, required where the server says so.
fn options(command: &AnyCommand, settings: &Guild) -> Vec<Value> {
    let mut options = command.options();
    require(&mut options, command.name(), settings);
    options
}

fn require(options: &mut [Value], command: &str, settings: &Guild) {
    for option in options {
        if let Some(inner) = option.get_mut("options").and_then(Value::as_array_mut) {
            require(inner, command, settings);
        } else if is_required_by_server(command, option["name"].as_str(), settings) {
            option["required"] = json!(true);
        }
    }
}

fn is_required_by_server(command: &str, option: Option<&str>, settings: &Guild) -> bool {
    match (option, command) {
        (Some("expiration"), "mute") => settings.infractions.defaults.mute_expiration.is_none(),
        (Some("reason"), "lock") => settings.lockdown.enforce_reason,
        (Some("reason"), "request") => settings.ban_requests.enforce_submission_reason,
        (Some("reason"), _) => {
            let action = match command {
                "warn" => InfractionKind::Warn,
                "mute" => InfractionKind::Mute,
                "kick" => InfractionKind::Kick,
                "ban" => InfractionKind::Ban,
                "unmute" => InfractionKind::Unmute,
                "unban" => InfractionKind::Unban,
                _ => return false,
            };
            settings.infractions.enforce_reason_on.contains(&action)
        }
        _ => false,
    }
}

fn put_required_first(options: &mut [Value]) {
    for option in options.iter_mut() {
        if let Some(inner) = option.get_mut("options").and_then(Value::as_array_mut) {
            put_required_first(inner);
        }
    }
    options.sort_by_key(|option| !is_required(option));
}

fn is_required(option: &Value) -> bool {
    option["required"] == true
}

fn add_lines(
    command: &AnyCommand,
    path: &str,
    options: &[Value],
    is_typed: bool,
    lines: &mut Vec<String>,
) {
    let name = |option: &Value| option["name"].as_str().unwrap_or_default().to_owned();
    let kind = |option: &Value| option["type"].as_u64().unwrap_or_default();

    let has_branches = options
        .iter()
        .any(|option| matches!(kind(option), SUBCOMMAND | SUBCOMMAND_GROUP));
    if has_branches {
        for option in options {
            let inner = option["options"].as_array().map_or(&[][..], Vec::as_slice);
            add_lines(
                command,
                &format!("{path} {}", name(option)),
                inner,
                is_typed,
                lines,
            );
        }
        return;
    }

    lines.push(command.with_flags(|flags| line(command, path, options, is_typed, flags)));
}

/// Writes how a command or one of its subcommands is used.
fn line(
    command: &AnyCommand,
    path: &str,
    options: &[Value],
    is_typed: bool,
    flags: &[Flag],
) -> String {
    let name = |option: &Value| option["name"].as_str().unwrap_or_default().to_owned();
    let mut parts = vec![path.to_owned()];
    for option in options {
        // A message has its files attached, not typed.
        if is_typed && option["type"] == ATTACHMENT {
            continue;
        }
        let name = name(option);
        let mut typed_flags = flags.iter().filter(|_| is_typed);
        let flag = typed_flags.find(|flag| flag.keys.contains(&name.as_str()));
        let written = match flag {
            Some(flag) if flag.takes_value => format!("--{} <{name}>", flag.keys[0]),
            Some(flag) => format!("--{}", flag.keys[0]),
            None => name,
        };
        parts.push(if is_required(option) {
            format!("<{written}>")
        } else {
            format!("[{written}]")
        });
    }

    if is_typed {
        let mut declared = Vec::new();
        add_names(&command.options(), &mut declared);
        for flag in flags {
            // A flag that stands for another subcommand's option belongs to that one only, and
            // this one's are there already.
            if flag
                .keys
                .iter()
                .any(|key| declared.iter().any(|name| name == key))
            {
                continue;
            }
            let value = if flag.takes_value { " <value>" } else { "" };
            parts.push(format!("[--{}{value}]", flag.keys[0]));
        }
    }
    parts.join(" ")
}

fn add_names(options: &[Value], names: &mut Vec<String>) {
    for option in options {
        names.extend(option["name"].as_str().map(str::to_owned));
        if let Some(inner) = option["options"].as_array() {
            add_names(inner, names);
        }
    }
}
