//! Reads what someone gave a command.

use std::{collections::HashMap, sync::Arc};

use repaint_config::{
    custom_commands::{Argument, ArgumentType},
    json_number,
};
use repaint_responses::Object;
use repaint_text::{format_number, is_permanent, length, parse_duration, parse_number};
use serde_json::{Value, json};

use super::keys;
use crate::{
    app::App,
    cache::member::{Member, User},
    handling::{Arguments, Failure, Interaction, parse_channel_id, parse_role_id, parse_user_id},
    ids::GuildId,
    variables::{member_variables, object, user_variables, with_prefix},
};

/// What's wrong with an argument.
pub struct Problem<'a> {
    pub argument: &'a Argument,
    pub is_missing: bool,
    /// Says what's wrong with it.
    pub message: String,
}

/// The variables of every argument, or the first problem.
pub type Read<'a> = Result<Object, Problem<'a>>;

/// What was given for an argument.
enum Given {
    /// Text, a number, or true or false.
    Plain(Value),
    User(Arc<User>),
    Member(Arc<Member>),
    /// A channel or role.
    Named {
        id: String,
        name: String,
    },
}

type Values<'a> = HashMap<&'a str, Given>;

fn invalid(argument: &Argument, message: impl Into<String>) -> Problem<'_> {
    Problem {
        argument,
        is_missing: false,
        message: message.into(),
    }
}

pub async fn from_interaction<'a>(
    app: &App,
    arguments: &'a [Argument],
    interaction: &Interaction,
) -> Result<Read<'a>, Failure> {
    let mut values = Values::new();
    for argument in arguments {
        let name = argument.name.as_str();
        let given = match argument.r#type {
            ArgumentType::User => interaction.picked_user(name).cloned().map(Given::User),
            ArgumentType::Member => {
                let member = interaction.picked_member(name).cloned();
                // A user who isn't in the server is wrong, not missing.
                if member.is_none() && interaction.picked_user(name).is_some() {
                    return Ok(Err(invalid(argument, "That user isn't in this server.")));
                }
                member.map(Given::Member)
            }
            ArgumentType::Channel | ArgumentType::Role => {
                let id = interaction.text(name);
                match id {
                    Some(id) => find_named(app, interaction.guild_id, argument.r#type, id).await?,
                    None => None,
                }
            }
            _ => interaction.option(name).cloned().map(Given::Plain),
        };
        values.extend(given.map(|given| (name, given)));
    }
    Ok(finish(app, interaction.guild_id, arguments, values))
}

pub async fn from_message<'a>(
    app: &App,
    guild_id: GuildId,
    arguments: &'a [Argument],
    mut typed: Arguments,
) -> Result<Read<'a>, Failure> {
    let mut values = Values::new();
    for argument in arguments.iter().filter(|argument| argument.flag) {
        let keys = keys(argument);
        if argument.r#type == ArgumentType::Boolean && typed.has(&keys) {
            values.insert(&argument.name, Given::Plain(true.into()));
            continue;
        }
        let Some(value) = typed.value(&keys) else {
            continue;
        };
        let Some(found) = find(app, guild_id, argument, value).await? else {
            return Ok(Err(invalid(argument, expectation(argument))));
        };
        values.insert(&argument.name, found);
    }

    for argument in arguments.iter().filter(|argument| !argument.flag) {
        if argument.r#type == ArgumentType::Text {
            let rest = typed.rest().map(|rest| Given::Plain(rest.into()));
            values.extend(rest.map(|rest| (argument.name.as_str(), rest)));
            continue;
        }
        let word = typed.parsed(|word| fits(argument, word).then(|| word.to_owned()));
        let Some(word) = word else {
            // One that can be left out is skipped: the word may be for the next.
            if argument.required && !typed.is_finished() {
                return Ok(Err(invalid(argument, expectation(argument))));
            }
            continue;
        };
        let Some(found) = find(app, guild_id, argument, &word).await? else {
            return Ok(Err(invalid(argument, not_found(argument))));
        };
        values.insert(&argument.name, found);
    }
    Ok(finish(app, guild_id, arguments, values))
}

fn finish<'a>(
    app: &App,
    guild_id: GuildId,
    arguments: &'a [Argument],
    mut values: Values<'_>,
) -> Read<'a> {
    let mut variables = Object::new();
    for argument in arguments {
        let default = || argument.default.clone().map(Given::Plain);
        let value = values.remove(argument.name.as_str()).or_else(default);
        let value = value.filter(|value| match value {
            Given::Plain(value) => !value.is_null() && value != "",
            _ => true,
        });
        let Some(value) = value else {
            if argument.required {
                return Err(Problem {
                    argument,
                    is_missing: true,
                    message: "This argument is required.".to_owned(),
                });
            }
            let nothing = match argument.r#type {
                ArgumentType::Boolean => false.into(),
                _ => Value::Null,
            };
            variables.insert(format!("args.{}", argument.name), nothing);
            continue;
        };
        if let Given::Plain(value) = &value
            && let Some(problem) = check(argument, value)
        {
            return Err(invalid(argument, problem));
        }
        variables.extend(describe(app, guild_id, argument, value));
    }
    Ok(variables)
}

/// Makes an argument's variables.
fn describe(app: &App, guild_id: GuildId, argument: &Argument, given: Given) -> Object {
    let name = format!("args.{}", argument.name);
    let inside = format!("{name}.");
    match given {
        Given::User(user) => {
            let mut variables = with_prefix(user_variables("user", &user), "user_", &inside);
            variables.extend(object!({ name: user.id }));
            variables
        }
        Given::Member(member) => {
            let own = member_variables("member", &app.cache, guild_id, &member);
            let mut variables = with_prefix(own, "member_", &inside);
            variables.extend(object!({ name: member.id() }));
            variables
        }
        Given::Named { id, name: own } => {
            let mention = match argument.r#type {
                ArgumentType::Role => format!("<@&{id}>"),
                _ => format!("<#{id}>"),
            };
            object!({
                name: id,
                format!("{inside}name"): own,
                format!("{inside}mention"): mention,
            })
        }
        Given::Plain(value) => match argument.r#type {
            ArgumentType::Duration => {
                let text = value.as_str().unwrap_or_default();
                let duration = parse_duration(text).filter(|_| !is_permanent(text));
                let duration = duration.map_or(Value::Null, json_number);
                object!({ name: text, format!("{inside}ms"): duration })
            }
            ArgumentType::Choice => {
                let mut choices = argument.choices.iter();
                let choice = choices.find(|choice| value == choice.value);
                let shown = choice.map_or_else(|| value.clone(), |choice| json!(choice.name));
                object!({ name: value, format!("{inside}name"): shown })
            }
            _ => object!({ name: value }),
        },
    }
}

/// Finds what's wrong with a value of the right kind.
fn check(argument: &Argument, value: &Value) -> Option<String> {
    let kind = argument.r#type;
    let (min, max) = (argument.min, argument.max);
    if let Some(number) = value.as_f64() {
        if kind == ArgumentType::Integer && number.fract() != 0.0 {
            return Some("Use a whole number.".to_owned());
        }
        if let Some(min) = min.filter(|min| number < *min) {
            return Some(format!("Use a number of at least {}.", format_number(min)));
        }
        if let Some(max) = max.filter(|max| number > *max) {
            return Some(format!("Use a number of at most {}.", format_number(max)));
        }
    }
    let text = value.as_str()?;
    match kind {
        ArgumentType::Word | ArgumentType::Text => {
            let characters = length(text) as f64;
            if let Some(min) = min.filter(|min| characters < *min) {
                return Some(format!("Use at least {} characters.", format_number(min)));
            }
            let max = max.filter(|max| characters > *max)?;
            Some(format!("Use at most {} characters.", format_number(max)))
        }
        ArgumentType::Duration if !is_duration(text) => {
            Some("Use a duration such as 10m, 2h, or 7d.".to_owned())
        }
        ArgumentType::Choice if argument.choices.iter().all(|choice| choice.value != text) => {
            Some(expectation(argument))
        }
        _ => None,
    }
}

fn is_duration(text: &str) -> bool {
    is_permanent(text) || parse_duration(text).is_some_and(|duration| duration > 0.0)
}

fn boolean(word: &str) -> Option<bool> {
    match word.to_lowercase().as_str() {
        "true" | "yes" | "on" | "y" => Some(true),
        "false" | "no" | "off" | "n" => Some(false),
        _ => None,
    }
}

fn choice(argument: &Argument, word: &str) -> Option<String> {
    let word = word.to_lowercase();
    let mut choices = argument.choices.iter();
    let choice = choices
        .find(|choice| choice.value.to_lowercase() == word || choice.name.to_lowercase() == word);
    choice.map(|choice| choice.value.clone())
}

fn number(word: &str) -> Option<f64> {
    parse_number(word).filter(|number| number.is_finite())
}

/// Whether a word looks like what an argument takes.
fn fits(argument: &Argument, word: &str) -> bool {
    match argument.r#type {
        ArgumentType::Integer | ArgumentType::Number => number(word).is_some(),
        ArgumentType::Boolean => boolean(word).is_some(),
        ArgumentType::User | ArgumentType::Member => parse_user_id(word).is_some(),
        ArgumentType::Channel => parse_channel_id(word).is_some(),
        ArgumentType::Role => parse_role_id(word).is_some(),
        ArgumentType::Duration => is_duration(word),
        ArgumentType::Choice => choice(argument, word).is_some(),
        ArgumentType::Word | ArgumentType::Text => true,
    }
}

/// Turns a word into an argument's value, or none when it doesn't fit or doesn't exist.
async fn find(
    app: &App,
    guild_id: GuildId,
    argument: &Argument,
    word: &str,
) -> Result<Option<Given>, Failure> {
    let plain = |value: Option<Value>| Ok(value.map(Given::Plain));
    match argument.r#type {
        ArgumentType::Integer | ArgumentType::Number => plain(number(word).map(json_number)),
        ArgumentType::Boolean => plain(boolean(word).map(Value::from)),
        ArgumentType::Choice => plain(choice(argument, word).map(Value::from)),
        ArgumentType::Duration => plain(is_duration(word).then(|| word.into())),
        ArgumentType::Word | ArgumentType::Text => plain(Some(word.into())),
        ArgumentType::User => {
            let Some(id) = parse_user_id(word) else {
                return Ok(None);
            };
            Ok(app.discord.user(id).await?.map(Given::User))
        }
        ArgumentType::Member => {
            let Some(id) = parse_user_id(word) else {
                return Ok(None);
            };
            Ok(app.discord.member(guild_id, id).await?.map(Given::Member))
        }
        ArgumentType::Channel => match parse_channel_id(word) {
            Some(id) => find_named(app, guild_id, argument.r#type, &id.to_string()).await,
            None => Ok(None),
        },
        ArgumentType::Role => match parse_role_id(word) {
            Some(id) => find_named(app, guild_id, argument.r#type, &id.to_string()).await,
            None => Ok(None),
        },
    }
}

/// Finds one of the server's channels or roles.
async fn find_named(
    app: &App,
    guild_id: GuildId,
    kind: ArgumentType,
    id: &str,
) -> Result<Option<Given>, Failure> {
    let name = if kind == ArgumentType::Role {
        let role = id.parse().ok().and_then(|id| app.cache.role(guild_id, id));
        role.map(|role| role.name.to_string())
    } else {
        let Ok(id) = id.parse() else {
            return Ok(None);
        };
        let channel = app.discord.channel(guild_id, id).await?;
        channel.map(|channel| match channel.name.as_deref() {
            Some(name) => name.to_owned(),
            None => id.to_string(),
        })
    };
    Ok(name.map(|name| Given::Named {
        id: id.to_owned(),
        name,
    }))
}

/// Says what an argument takes.
fn expectation(argument: &Argument) -> String {
    let text = match argument.r#type {
        ArgumentType::Word => "Enter a value.",
        ArgumentType::Text => "Enter some text.",
        ArgumentType::Integer => "Enter a whole number.",
        ArgumentType::Number => "Enter a number.",
        ArgumentType::Boolean => "Enter yes or no.",
        ArgumentType::User => "Mention a user or enter their ID.",
        ArgumentType::Member => "Mention a member or enter their ID.",
        ArgumentType::Channel => "Mention a channel or enter its ID.",
        ArgumentType::Role => "Mention a role or enter its ID.",
        ArgumentType::Duration => "Enter a duration such as 10m, 2h, or 7d.",
        ArgumentType::Choice => {
            let choices = argument.choices.iter().map(|choice| choice.value.as_str());
            let choices: Vec<_> = choices.collect();
            return format!("Choose one of: {}.", choices.join(", "));
        }
    };
    text.to_owned()
}

fn not_found(argument: &Argument) -> String {
    match argument.r#type {
        ArgumentType::Member => "That member isn't in this server.".to_owned(),
        ArgumentType::User => "That user doesn't exist.".to_owned(),
        ArgumentType::Channel => "That channel isn't in this server.".to_owned(),
        ArgumentType::Role => "That role isn't in this server.".to_owned(),
        _ => expectation(argument),
    }
}
