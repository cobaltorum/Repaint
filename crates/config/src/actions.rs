//! What the actions of rules, punishments and thresholds have in common.

use std::collections::HashSet;
use std::sync::{Arc, LazyLock};

use repaint_responses::{Format, Kind, Object, Variables, compile, variable_group};
use repaint_text::parse_duration;
use serde_json::Value;

use crate::rules::{Issues, PathPart, Rule, anything, ids, int, record, settings, text};

/// The longest a timer can run, in milliseconds.
pub const MAX_TIMER_DELAY: i64 = 2_147_483_647;

/// The longest a Create Message action can keep its message before deleting it, in milliseconds.
pub const MAX_MESSAGE_DELETE_DELAY: i64 = 60_000;

pub const MIN_MUTE_DURATION: i64 = 60_000;
pub const MAX_MUTE_DURATION: i64 = 28 * 24 * 60 * 60 * 1_000;

/// Extends a path with more steps.
macro_rules! at {
    ($($part:expr),* $(,)?) => {
        [$($crate::rules::PathPart::from($part)),*]
    };
}
pub(crate) use at;

/// How long to wait before deleting something, in milliseconds.
pub(crate) fn deletion_delay() -> Rule {
    int().between(0, MAX_TIMER_DELAY)
}

pub(crate) fn mute_duration(value: &Value) -> bool {
    duration_within(value, MIN_MUTE_DURATION, MAX_MUTE_DURATION)
}

pub(crate) fn duration_within(value: &Value, least: i64, most: i64) -> bool {
    value
        .as_str()
        .and_then(parse_duration)
        .is_some_and(|duration| duration >= least as f64 && duration <= most as f64)
}

/// Whether a list holds everything once.
pub(crate) fn is_unique(value: &Value) -> bool {
    let mut seen = HashSet::new();
    value
        .as_array()
        .into_iter()
        .flatten()
        .all(|item| seen.insert(item))
}

/// Whether every item of a list has its own value for a field.
pub(crate) fn is_unique_by(value: &Value, field: &str) -> bool {
    let mut seen = HashSet::new();
    value
        .as_array()
        .into_iter()
        .flatten()
        .all(|item| seen.insert(item.get(field)))
}

/// Whether only the actions that can each send a different message are repeated.
pub(crate) fn has_unique_actions(actions: &Value) -> bool {
    let mut seen = HashSet::new();
    let kinds = actions
        .as_array()
        .into_iter()
        .flatten()
        .map(|action| &action["type"]);
    kinds
        .filter(|kind| *kind != "CreateMessage" && *kind != "Alert")
        .all(|kind| seen.insert(kind))
}

pub(crate) const REPEATED_ACTIONS: &str =
    "Only Create Message and Alert actions can be added more than once.";

/// Roles to add or remove.
fn roles() -> Rule {
    ids()
        .at_least(1)
        .at_most(25)
        .refine(is_unique, "Roles must be unique.")
}

settings! {
    /// Adds or removes the selected roles, and leaves the others.
    pub struct ChangeRoles {
        pub roles: Vec<String> = roles(),
    }

    /// Replaces the roles Repaint can change. Managed and higher ones stay.
    pub struct SetRoles {
        /// An empty list removes every role it can.
        pub roles: Vec<String> = ids().at_most(25).refine(is_unique, "Roles must be unique."),
    }

    /// An action that needs no settings.
    pub struct Plain {}

    /// Where a Create Message action posts.
    pub struct Delivery {
        /// The channel, as an ID or a channel ID variable.
        pub channel_id: String = id_reference(),

        /// The message to reply to, as an ID or a message ID variable.
        pub reference_id: Option<String> = id_reference().or_null(),

        /// How long the message stays, in milliseconds.
        pub delete_after_ms: Option<i64> = delete_after(),
    }

    /// The same, in the message's own channel unless another is chosen.
    pub struct ReplyDelivery {
        pub channel_id: String = id_reference().default("${message_channel_id}"),
        pub reference_id: Option<String> = id_reference().or_null(),
        pub delete_after_ms: Option<i64> = delete_after(),
    }
}

fn delete_after() -> Rule {
    int()
        .positive()
        .most(MAX_MESSAGE_DELETE_DELAY as f64)
        .or_null()
}

/// A Discord ID, or one `${variable}` that holds one when the action runs.
pub(crate) fn id_reference() -> Rule {
    text()
        .trim()
        .pattern(r"^(\d{17,20}|\$\{[a-z0-9_]+\})$")
        .or("Provide a Discord ID or a single ${variable}.")
}

/// The variable a setting names, or nothing when it's an ID.
pub fn referenced_variable(value: &str) -> Option<&str> {
    let name = value.strip_prefix("${")?.strip_suffix('}')?;
    let is_name = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_';
    (!name.is_empty() && name.bytes().all(is_name)).then_some(name)
}

/// Finds the ID a setting stands for when an action runs.
pub fn resolve_id<'v>(value: &'v str, variables: &'v Object) -> Option<&'v str> {
    let Some(name) = referenced_variable(value) else {
        return Some(value);
    };
    let id = variables.get(name)?.as_str()?;
    let is_id = (17..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit());
    is_id.then_some(id)
}

/// Checks that a Create Message action only names variables that hold the right kind of ID.
pub(crate) fn check_targets(
    channel_id: &str,
    reference_id: Option<&str>,
    variables: &Variables,
    path: &[PathPart],
    issues: &mut Issues,
) {
    for (field, value, suffix) in [
        ("channel_id", Some(channel_id), "channel_id"),
        ("reference_id", reference_id, "message_id"),
    ] {
        let Some(name) = value.and_then(referenced_variable) else {
            continue;
        };
        if name.ends_with(suffix) && variables.get(name).is_some() {
            continue;
        }
        let kind = suffix.replace('_', " ");
        issues.add(
            [path, &at![field]].concat(),
            format!("\"${{{name}}}\" is not a {kind} variable here."),
        );
    }
}

/// A message template. What it says is only checked where its variables are known.
pub(crate) fn template() -> Rule {
    record(text(), anything())
}

/// Checks a message template against the variables it can use.
pub(crate) fn check_template(
    template: &Object,
    variables: &Variables,
    path: &[PathPart],
    issues: &mut Issues,
) {
    if let Err(error) = compile(template, variables, Kind::Normal, Format::Message, true) {
        issues.add(
            [path, &at!["template"], &error.path].concat(),
            error.message,
        );
    }
}

pub(crate) fn variables_of(groups: &[&str]) -> Variables {
    let groups = groups.iter().map(|name| variable_group(name).cloned());
    Variables::new(
        groups
            .collect::<Option<Vec<Arc<_>>>>()
            .expect("the groups exist"),
    )
}

/// What a message about an infraction can say.
pub static INFRACTION_VARIABLES: LazyLock<Variables> =
    LazyLock::new(|| variables_of(&["common", "executor_member", "target_member", "infraction"]));

/// What a message about an automod match can say.
pub static AUTOMOD_VARIABLES: LazyLock<Variables> =
    LazyLock::new(|| variables_of(&["common", "target_member", "automod"]));
