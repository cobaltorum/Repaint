//! Commands that servers build themselves from steps.

mod messages;
mod plan;
mod presets;
mod steps;
mod tables;
mod test_run;
mod variables;

use repaint_text::{is_permanent, parse_duration};
use serde_json::Value;

use crate::actions::{at, deletion_delay, duration_within};
use crate::rules::{
    Issues, Rule, any_of, boolean, choices, ids, list, number, settings, switch, text,
};
use crate::tiers::Limit;

pub use messages::{DONE_TEMPLATE, Message, MessageKind};
pub(crate) use plan::check_steps;
pub use plan::{Plan, Scopes};
pub use presets::{Preset, permission_for};
pub(crate) use presets::{Punishing, punishing_command};
pub(crate) use steps::expression;
pub use steps::*;
pub(crate) use tables::check_tables;
pub use tables::{Table, TableEntry};
pub use test_run::{Outcome, TestEntry, TestInput, TestRun};
pub use variables::{argument_variables, base_variables, step_variables};

/// The most steps one command can have, counting nested ones.
pub const MAX_STEPS: usize = 100;

/// How many levels deep steps can be inside each other.
pub const MAX_DEPTH: usize = 8;

const ONE_DAY: i64 = 24 * 60 * 60 * 1_000;

choices! {
    /// A permission that a command can require.
    pub enum Permission {
        Administrator,
        ManageGuild,
        ManageRoles,
        ManageChannels,
        ManageMessages,
        ManageNicknames,
        ManageThreads,
        ModerateMembers,
        KickMembers,
        BanMembers,
        ViewAuditLog,
        MentionEveryone,
    }

    pub enum ArgumentType {
        /// One word, or several in quotes.
        Word = "string",
        /// The rest of the message.
        Text = "text",
        Integer = "integer",
        Number = "number",
        Boolean = "boolean",
        User = "user",
        Member = "member",
        Channel = "channel",
        Role = "role",
        Duration = "duration",
        Choice = "choice",
    }

    /// Who waits when a command was just used.
    pub enum CooldownScope {
        User = "user",
        Channel = "channel",
        Guild = "guild",
    }
}

settings! {
    pub struct CustomCommand {
        pub name: String = text()
            .trim()
            .pattern(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
            .or("Use lowercase letters, numbers, and separating dashes.")
            .at_most(32),
        pub description: String = text()
            .trim()
            .at_least(1)
            .at_most(100)
            .default("A custom command."),
        pub enabled: bool = switch(true),
        pub aliases: Vec<String> = list(
            text()
                .trim()
                .pattern(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
                .at_most(32),
        )
        .at_most(10)
        .or_empty(),
        /// What members need, unless the server overrides it.
        pub permissions: Vec<Permission> = list(Permission::rule()).at_most(12).or_empty(),
        /// Whether replies are private. Null follows the server's setting.
        pub ephemeral: Option<bool> = boolean().or_null(),
        pub delete_input_after: Option<i64> = deletion_delay().or_null(),
        pub delete_output_after: Option<i64> = deletion_delay().or_null(),
        pub messages: CommandMessages = CommandMessages::rule().filled(),
        pub cooldown: Option<Cooldown> = Cooldown::rule().or_null(),
        pub arguments: Vec<Argument> = list(Argument::rule()).at_most(25).or_empty(),
        pub steps: Steps = list(Step::rule()).at_most(MAX_STEPS).or_empty(),
    }
    check check_steps;

    /// What Repaint says instead of its own messages about the command.
    pub struct CommandMessages {
        pub cooldown: Option<Message> = Message::rule(),
        pub failed: Option<Message> = Message::rule(),
        /// Sent when a slash command ends without a reply.
        pub done: Option<Message> = Message::rule(),
        pub denied: Option<Message> = Message::rule(),
        pub expired: Option<Message> = Message::rule(),
        pub not_allowed: Option<Message> = Message::rule(),
        pub already_pressed: Option<Message> = Message::rule(),
    }

    pub struct Cooldown {
        pub scope: CooldownScope = CooldownScope::rule().default(CooldownScope::User),
        pub duration: String = text().trim().refine(
            |value| duration_within(value, 1_000, ONE_DAY),
            "Use a duration from 1 second to 1 day.",
        ),
        pub bypass_roles: Vec<String> = ids().at_most(25).or_empty(),
    }

    pub struct Argument {
        pub name: String = argument_name(),
        pub description: String = text().trim().at_least(1).at_most(100),
        pub r#type: ArgumentType = ArgumentType::rule(),
        pub required: bool = switch(false),
        /// Whether it's given by name, such as `--reason`.
        pub flag: bool = switch(false),
        /// One letter that stands for its name.
        pub short: Option<String> = text()
            .pattern("^[a-z]$")
            .or("Use one lowercase letter.")
            .or_null(),
        /// The lowest number, or the shortest text.
        pub min: Option<f64> = number().or_null(),
        pub max: Option<f64> = number().or_null(),
        pub choices: Vec<ArgumentChoice> = list(ArgumentChoice::rule()).at_most(25).or_empty(),
        pub default: Option<Value> = scalar().or_null(),
        /// The table whose keys are suggested.
        pub autocomplete: Option<String> = step_id().or_null(),
        pub messages: ArgumentMessages = ArgumentMessages::rule().filled(),
    }
    check check_argument;

    pub struct ArgumentChoice {
        pub name: String = text().trim().at_least(1).at_most(100),
        pub value: String = text().trim().at_least(1).at_most(100),
    }

    pub struct ArgumentMessages {
        pub missing: Option<Message> = Message::rule(),
        pub invalid: Option<Message> = Message::rule(),
    }
}

pub(crate) fn max_commands() -> usize {
    Limit::CustomCommands.ceiling() as usize
}

fn argument_name() -> Rule {
    text()
        .trim()
        .pattern("^[a-z0-9_]{1,32}$")
        .or("Use 1–32 lowercase letters, numbers, and underscores.")
}

/// The name of a step, a variable or a table.
pub(crate) fn step_id() -> Rule {
    text()
        .trim()
        .pattern("^[a-z][a-z0-9_]{0,31}$")
        .or("Start with a letter, then use up to 31 lowercase letters, numbers, and underscores.")
}

/// Text, a number, or true or false.
fn scalar() -> Rule {
    any_of(vec![text(), number(), boolean()])
}

fn check_argument(argument: &Argument, issues: &mut Issues) {
    use ArgumentType::{Choice, Integer, Number, Text, Word};

    let kind = argument.r#type;
    if argument.autocomplete.is_some() && !matches!(kind, Word | Text) {
        issues.add(
            at!["autocomplete"],
            "Only text arguments can suggest values.",
        );
    }
    if kind == Choice && argument.choices.is_empty() {
        issues.add(at!["choices"], "Add at least one choice.");
    }
    if kind != Choice && !argument.choices.is_empty() {
        issues.add(at!["choices"], "Only choice arguments have choices.");
    }
    if argument.short.is_some() && !argument.flag {
        issues.add(at!["short"], "Only named arguments have a short name.");
    }
    if kind == Text && argument.flag {
        issues.add(at!["flag"], "A rest-of-message argument can't be named.");
    }

    let has_range = matches!(kind, Integer | Number | Word | Text);
    if !has_range && (argument.min.is_some() || argument.max.is_some()) {
        issues.add(at!["min"], "Only numbers and text have limits.");
    }
    if let (Some(min), Some(max)) = (argument.min, argument.max)
        && min > max
    {
        issues.add(at!["max"], "The minimum can't be above the maximum.");
    }

    let Some(default) = &argument.default else {
        return;
    };
    if argument.required {
        issues.add(at!["default"], "Required arguments can't have a default.");
    } else if !is_valid_default(argument, default) {
        issues.add(
            at!["default"],
            "This default doesn't match the argument's type.",
        );
    }
}

fn is_valid_default(argument: &Argument, default: &Value) -> bool {
    match argument.r#type {
        ArgumentType::Boolean => default.is_boolean(),
        ArgumentType::Integer => default.as_f64().is_some_and(|value| value.fract() == 0.0),
        ArgumentType::Number => default.is_number(),
        ArgumentType::Choice => argument
            .choices
            .iter()
            .any(|choice| *default == choice.value),
        ArgumentType::Duration => default.as_str().is_some_and(|text| {
            is_permanent(text) || parse_duration(text).is_some_and(|duration| duration > 0.0)
        }),
        ArgumentType::Word | ArgumentType::Text => default.is_string(),
        _ => false,
    }
}
