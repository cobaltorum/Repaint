//! What the actions of rules, punishments and thresholds have in common.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

use NeededPermission::{
    BanMembers, KickMembers, ManageMessages, ManageNicknames, TimeoutMembers, ViewAuditLog,
};
use indexmap::IndexMap;
use repaint_responses::{
    Format, Kind, Object, VariableDefinition, VariableGroup, VariableType, Variables, compile,
    variable_group,
};
use repaint_text::parse_duration;
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    Guild,
    detection::RiskCheck,
    moderation::ScreeningAction,
    rules::{
        Issues, PathPart, Rule, anything, choices, ids, int, record, settings, stable_json, text,
    },
};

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

// Describes variables that only settings know about.

/// A variable's name and what's in it. Its type is that of its example.
pub(crate) type Variable = (String, Arc<VariableDefinition>);

pub(crate) fn variable(
    name: impl Into<String>,
    description: impl Into<String>,
    example: impl Into<Value>,
) -> Variable {
    let example = example.into();
    let kind = match example {
        Value::Bool(_) => VariableType::Boolean,
        Value::Number(_) => VariableType::Number,
        _ => VariableType::String,
    };
    let definition = VariableDefinition {
        kind,
        description: description.into(),
        example,
        nullable: false,
        items: VariableGroup::new(),
    };

    (name.into(), Arc::new(definition))
}

/// A list of items with these fields.
pub(crate) fn list_variable(
    name: impl Into<String>,
    description: impl Into<String>,
    items: VariableGroup,
) -> Variable {
    let example = items
        .iter()
        .map(|(name, definition)| (name.clone(), definition.example.clone()))
        .collect();
    let definition = VariableDefinition {
        kind: VariableType::Collection,
        description: description.into(),
        example: Value::Array(vec![Value::Object(example)]),
        nullable: false,
        items,
    };

    (name.into(), Arc::new(definition))
}

/// A list where each item is only its text.
pub(crate) fn text_list_variable(
    name: impl Into<String>,
    description: impl Into<String>,
) -> Variable {
    let item = variable("value", "The item's text.", "item");
    list_variable(name, description, VariableGroup::from_iter([item]))
}

/// The same variable, which can also be empty. Lists never are.
pub(crate) fn or_empty(definition: &Arc<VariableDefinition>) -> Arc<VariableDefinition> {
    if definition.nullable || definition.kind == VariableType::Collection {
        return definition.clone();
    }
    let mut definition = VariableDefinition::clone(definition);
    definition.nullable = true;
    Arc::new(definition)
}

/// One of the groups that messages share, such as `member`.
pub(crate) fn shared_group(name: &str) -> &'static Arc<VariableGroup> {
    variable_group(name).expect("the group exists")
}

// What someone needs in Discord to have Repaint do something for them. Without it, the dashboard
// would let its users go around their own permissions.

choices! {
    /// A Discord permission, by the name people see.
    pub enum NeededPermission {
        BanMembers = "Ban Members",
        KickMembers = "Kick Members",
        TimeoutMembers = "Timeout Members",
        ManageMessages = "Manage Messages",
        ManageNicknames = "Manage Nicknames",
        ViewAuditLog = "View Audit Log",
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Need {
    Permission {
        permission: NeededPermission,
    },
    /// Being able to give and take this role.
    Role {
        #[serde(rename = "roleId")]
        role_id: String,
    },
    /// Being able to give and take any role Repaint can.
    AnyRole,
}

impl From<NeededPermission> for Need {
    fn from(permission: NeededPermission) -> Self {
        Self::Permission { permission }
    }
}

/// Something a setting makes Repaint do, and what doing it by hand takes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Requirement {
    /// The setting in words, such as `automod rule "Spam"`.
    pub setting: String,
    pub need: Need,
}

impl Guild {
    /// Finds what saving these settings takes that the `saved` ones didn't. A setting that's
    /// changed in any way counts as new.
    pub fn new_requirements(&self, saved: &Self) -> Vec<Requirement> {
        let known: HashSet<String> = saved.keyed_requirements().into_keys().collect();
        let requirements = self.keyed_requirements().into_iter();
        requirements
            .filter(|(key, _)| !known.contains(key))
            .map(|(_, requirement)| requirement)
            .collect()
    }

    /// Everything these settings take.
    pub fn requirements(&self) -> Vec<Requirement> {
        self.keyed_requirements().into_values().collect()
    }

    /// The same, by what the setting does and what it takes.
    fn keyed_requirements(&self) -> IndexMap<String, Requirement> {
        let mut found = Found::default();

        let automod = &self.automod;
        if automod.enabled {
            for rule in automod.rules.iter().filter(|rule| rule.enabled) {
                let setting = format!("automod rule \"{}\"", rule.name);
                found.within(format!("automod:{}", rule.id), setting, rule);
            }

            for rule in automod.native_rules.iter().filter(|rule| rule.enabled) {
                let setting = format!("native AutoMod rule \"{}\"", rule.name);
                found.within(format!("native:{}", rule.rule_id), setting, rule);
            }

            for rule in automod.name_rules.iter().filter(|rule| rule.enabled) {
                let setting = format!("name rule \"{}\"", rule.name);
                found.within(format!("name-rule:{}", rule.id), setting, rule);
            }

            if automod.dehoist_names {
                found.fixed(
                    "dehoist",
                    "removing leading symbols from names",
                    ManageNicknames,
                );
            }
        }

        for threshold in &self.infractions.thresholds {
            found.within(
                format!("threshold:{}", threshold.id),
                "an infraction threshold",
                &threshold.actions,
            );
        }

        if let Value::Object(punishments) = json!(self.infractions.actions) {
            for (punishment, actions) in punishments {
                found.within(
                    format!("infraction-actions:{punishment}"),
                    format!("the actions after a {}", punishment.to_lowercase()),
                    actions,
                );
            }
        }

        for command in self
            .commands
            .custom
            .iter()
            .filter(|command| command.enabled)
        {
            found.within(
                format!("command:{}", command.name),
                format!("the /{} command", command.name),
                command,
            );
        }

        let joins = &self.join_protection;
        if joins.screen_joins {
            let needs = match joins.screening_action {
                ScreeningAction::None => Vec::new(),
                ScreeningAction::AddRoles => joins.screening_roles.iter().map(role).collect(),
                ScreeningAction::Kick => vec![KickMembers.into()],
                ScreeningAction::Ban => vec![BanMembers.into()],
            };
            let value = json!([joins.screening_action, joins.screening_roles]);
            found.add("join-screening", "join screening", &value, needs);
        }

        let reports = &self.message_reports;
        if reports.enabled && reports.automation.delete_message_on_resolve {
            found.fixed(
                "delete-on-resolve",
                "deleting messages when reports are resolved",
                ManageMessages,
            );
        }

        let detection = &self.detection;
        if detection.enabled {
            // These checks read what Discord shows only with a permission.
            let risk = &detection.risk_analysis;
            if risk.is_on(RiskCheck::BannedName) {
                found.add(
                    "risk:banned_name",
                    "comparing names with banned members'",
                    &json!(risk.banned_name),
                    vec![BanMembers.into()],
                );
            }

            if risk.is_on(RiskCheck::LinkedBanned) {
                found.fixed(
                    "risk:linked_banned",
                    "telling of accounts linked to banned ones",
                    BanMembers,
                );
            }

            if risk.is_on(RiskCheck::QuickReturn) {
                found.fixed(
                    "risk:quick_return",
                    "telling of quick returns",
                    ViewAuditLog,
                );
            }

            for flow in detection.flows.iter().filter(|flow| flow.enabled) {
                let setting = format!("AI Auto Moderation flow \"{}\"", flow.name);
                found.within(format!("flow:{}", flow.id), setting, &flow.levels);
            }
        }

        if self.ban_requests.enabled && self.ban_requests.automatically_timeout {
            found.fixed(
                "ban-request-timeout",
                "timing out members under a ban request",
                TimeoutMembers,
            );
        }

        found.0
    }
}

#[derive(Default)]
struct Found(IndexMap<String, Requirement>);

impl Found {
    fn add(&mut self, id: &str, setting: &str, value: &Value, needs: Vec<Need>) {
        let state = format!("{id}:{}", stable_json(value));
        for need in needs {
            let key = format!("{state}:{}", json!(need));
            let setting = setting.to_owned();
            self.0.insert(key, Requirement { setting, need });
        }
    }

    /// Adds a setting that's only on or off.
    fn fixed(&mut self, id: &str, setting: &str, permission: NeededPermission) {
        self.add(id, setting, &Value::Bool(true), vec![permission.into()]);
    }

    /// Adds a setting that takes whatever the actions in it do.
    fn within(&mut self, id: String, setting: impl AsRef<str>, value: impl Serialize) {
        let value = json!(value);
        let mut needs = Vec::new();
        find_needs(&value, &mut needs);
        self.add(&id, setting.as_ref(), &value, needs);
    }
}

fn role(id: impl ToString) -> Need {
    let role_id = id.to_string();
    Need::Role { role_id }
}

/// Looks through settings for actions, however deep they are. Going by their saved form means no
/// kind of step or action can be forgotten here when it holds others.
fn find_needs(value: &Value, needs: &mut Vec<Need>) {
    match value {
        Value::Array(items) => {
            for item in items {
                find_needs(item, needs);
            }
        }
        Value::Object(fields) => {
            needs.extend(needs_of(value));
            for field in fields.values() {
                find_needs(field, needs);
            }
        }
        _ => {}
    }
}

/// What one action takes.
fn needs_of(action: &Value) -> Vec<Need> {
    match action["type"].as_str().unwrap_or_default() {
        "AddRoles" | "RemoveRoles" => {
            let roles = action["roles"].as_array().into_iter().flatten();
            roles.filter_map(Value::as_str).map(role).collect()
        }
        "SetRoles" => vec![Need::AnyRole],
        "CreateInfractions" => [
            ("mute", TimeoutMembers),
            ("kick", KickMembers),
            ("ban", BanMembers),
        ]
        .into_iter()
        .filter(|(kind, _)| action[kind].is_object())
        .map(|(_, permission)| permission.into())
        .collect(),
        "Punish" | "Infraction" => match action["action"].as_str().unwrap_or_default() {
            "Mute" | "Unmute" => vec![TimeoutMembers.into()],
            "Kick" => vec![KickMembers.into()],
            "Ban" | "Unban" => vec![BanMembers.into()],
            _ => Vec::new(),
        },
        "Timeout" | "UpdateInfraction" => vec![TimeoutMembers.into()],
        // Undoing lifts a timeout or a ban, whichever the infraction turns out to be.
        "DeleteInfraction" if action["undo"] != false => {
            vec![TimeoutMembers.into(), BanMembers.into()]
        }
        "Delete" | "DeleteContent" | "ManageMessage" => vec![ManageMessages.into()],
        "Rename" | "SetNickname" => vec![ManageNicknames.into()],
        _ => Vec::new(),
    }
}
