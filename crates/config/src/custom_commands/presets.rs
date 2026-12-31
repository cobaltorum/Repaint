//! Commands to start from. They're written as settings are saved, with only what isn't a default.

use serde_json::{Value, json};

use super::Permission;
use super::steps::Punishment;
use crate::rules::choices;

choices! {
    pub enum Preset {
        Blank,
        Warn,
        Mute,
        Kick,
        Ban,
        Unmute,
        Unban,
        MemberReview = "Member review",
    }
}

/// The permission a punishment needs, as with the built-in commands.
pub fn permission_for(punishment: Punishment) -> Permission {
    match punishment {
        Punishment::Warn | Punishment::Mute | Punishment::Unmute => Permission::ModerateMembers,
        Punishment::Kick => Permission::KickMembers,
        Punishment::Ban | Punishment::Unban => Permission::BanMembers,
    }
}

impl Preset {
    /// Makes a command to edit.
    pub fn command(self, name: &str) -> Value {
        let action = match self {
            Self::Blank => {
                return json!({
                    "name": name,
                    "description": "A custom command.",
                    "steps": [
                        { "type": "Reply", "template": { "content": "Hello, ${executor_mention}!" } },
                    ],
                });
            }
            Self::MemberReview => return member_review(name),
            Self::Warn => Punishment::Warn,
            Self::Mute => Punishment::Mute,
            Self::Kick => Punishment::Kick,
            Self::Ban => Punishment::Ban,
            Self::Unmute => Punishment::Unmute,
            Self::Unban => Punishment::Unban,
        };
        punishing_command(&Punishing {
            name,
            action: &json!(action),
            description: None,
            fixed: None,
        })
    }
}

/// A command that punishes a member.
pub(crate) struct Punishing<'a> {
    pub(crate) name: &'a str,
    /// Saved settings can hold anything here. Checking the command says what's wrong with it.
    pub(crate) action: &'a Value,
    pub(crate) description: Option<&'a str>,
    /// The reason and duration it always uses, instead of asking for them.
    pub(crate) fixed: Option<(&'a str, &'a str)>,
}

pub(crate) fn punishing_command(command: &Punishing<'_>) -> Value {
    let verb = command.action.as_str().unwrap_or_default();
    let permission = Punishment::ALL
        .iter()
        .find(|punishment| json!(punishment) == *command.action)
        .map(|punishment| permission_for(*punishment));
    let target = if verb == "Unban" { "user" } else { "member" };

    let mut arguments = vec![json!({
        "name": target,
        "description": if verb == "Unban" {
            "The user to unban.".to_owned()
        } else {
            format!("The member to {}.", verb.to_lowercase())
        },
        "type": target,
        "required": true,
    })];
    let has_duration = command.fixed.is_none() && matches!(verb, "Warn" | "Mute" | "Ban");
    if has_duration {
        arguments.push(json!({
            "name": "duration",
            "description": if verb == "Mute" { "How long to mute them." } else { "When it expires." },
            "type": "duration",
        }));
    }
    if command.fixed.is_none() {
        arguments.push(json!({ "name": "reason", "description": "Why.", "type": "text" }));
    }

    let (reason, duration) = command.fixed.unwrap_or((
        "${args.reason}",
        if has_duration { "${args.duration}" } else { "" },
    ));
    json!({
        "name": command.name,
        "description": command
            .description
            .map_or_else(|| format!("{verb} a member."), str::to_owned),
        "permissions": [permission],
        "arguments": arguments,
        "steps": [{
            "type": "Punish",
            "id": "punishment",
            "action": command.action,
            "user": format!("args.{target}"),
            "reason": reason,
            "duration": duration,
            "respond": true,
        }],
    })
}

/// Sums up a member's recent infractions.
fn member_review(name: &str) -> Value {
    json!({
        "name": name,
        "description": "Review a member's recent infractions.",
        "permissions": ["ModerateMembers"],
        "ephemeral": true,
        "arguments": [{
            "name": "member",
            "description": "The member to review.",
            "type": "member",
            "required": true,
        }],
        "steps": [
            { "type": "GetInfractions", "id": "history", "user": "args.member", "limit": 5 },
            {
                "type": "If",
                "condition": "steps.history.count == 0",
                "then": [
                    {
                        "type": "Reply",
                        "template": { "content": "${args.member.mention} has no infractions." },
                    },
                    { "type": "Stop" },
                ],
            },
            {
                "type": "Reply",
                "template": {
                    "embeds": [{
                        "title": "${args.member.display_name}",
                        "description": "Their ${steps.history.count} most recent infractions.",
                        "fields": {
                            "$each": "steps.history.infractions",
                            "$as": "entry",
                            "$template": { "name": "${entry.title}", "value": "${entry.value}" },
                        },
                    }],
                },
            },
        ],
    })
}
