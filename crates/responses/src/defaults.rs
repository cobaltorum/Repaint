//! The messages Repaint sends until a server owner changes them.
//!
//! Each file in `defaults/` holds one feature's messages. Entries starting with `...` are filled in
//! from `shared.json`: groups of variables, and blocks that several messages show.

use std::sync::{Arc, LazyLock, OnceLock};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    Object,
    compile::{Compiled, Format, Kind, compile},
};

macro_rules! read {
    ($($name:literal),* $(,)?) => {
        [$(($name, include_str!(concat!("../defaults/", $name, ".json")))),*]
    };
}

/// In the order the dashboard lists them.
const FILES: [(&str, &str); 36] = read![
    "help",
    "purge",
    "logging",
    "avatar",
    "slowmode",
    "lockdown",
    "notes",
    "nickname",
    "join_protection",
    "adaptive_slowmode",
    "name_filter",
    "command",
    "ping",
    "highlights",
    "quick_actions",
    "user_info",
    "ban_request",
    "detection",
    "reports",
    "search_messages",
    "list_infractions",
    "inspect_infraction",
    "update_infraction_reason",
    "update_infraction_expiration",
    "delete_infraction",
    "evidence",
    "clear_infractions",
    "clear_open",
    "warn",
    "mute",
    "kick",
    "ban",
    "unmute",
    "mass_punishments",
    "unban",
    "audit_log",
];

/// Member and user variables, whose names start with who they describe.
const PEOPLE: [(&str, &str, &str); 5] = [
    ("executor_member", "executor_", "member"),
    ("target_member", "target_", "member"),
    ("reviewer_member", "reviewer_", "member"),
    ("target_user", "target_", "user"),
    ("requester_user", "requester_", "user"),
];

/// A message Repaint sends, and what server owners can change about it.
#[derive(Debug)]
pub struct Definition {
    pub label: String,
    pub kind: Kind,
    pub format: Format,
    pub variables: Variables,
    pub template: Object,
    /// Files Repaint makes and sends along, which can be turned off.
    pub attachments: IndexMap<String, Attachment>,
    compiled: OnceLock<Compiled>,
}

#[derive(Debug, Deserialize)]
pub struct Attachment {
    pub label: String,
    pub description: String,
    /// An example of its name, for previews.
    pub filename: String,
}

impl Definition {
    /// The default message, ready to render.
    pub fn compiled(&self) -> &Compiled {
        self.compiled.get_or_init(|| {
            #[expect(clippy::expect_used, reason = "a test compiles every default message")]
            compile(
                &self.template,
                &self.variables,
                self.kind,
                self.format,
                true,
            )
            .expect("a default message compiles")
        })
    }
}

#[derive(Deserialize)]
struct Shared {
    blocks: IndexMap<String, Vec<Value>>,
    variables: IndexMap<String, Arc<VariableGroup>>,
}

#[derive(Deserialize)]
struct File {
    #[serde(default)]
    variables: VariableGroup,
    responses: IndexMap<String, FileResponse>,
}

#[derive(Deserialize)]
struct FileResponse {
    label: String,
    #[serde(rename = "type")]
    kind: Kind,
    #[serde(default)]
    format: Format,
    variables: Vec<FileVariable>,
    #[serde(default)]
    attachments: IndexMap<String, Attachment>,
    default: Object,
}

/// A variable a message offers.
#[derive(Deserialize)]
#[serde(untagged)]
enum FileVariable {
    /// One of the file's own variables, or a shared group.
    Named(String),
    /// One that means something else in this message than in the rest of its file.
    Own(VariableGroup),
}

static SHARED: LazyLock<Shared> = LazyLock::new(|| {
    let mut shared: Shared = read_file("shared", include_str!("../defaults/shared.json"));
    for (name, prefix, source) in PEOPLE {
        let group = shared.variables[source]
            .iter()
            .map(|(name, definition)| (format!("{prefix}{name}"), definition.clone()))
            .collect();
        shared.variables.insert(name.to_owned(), Arc::new(group));
    }

    shared
});

static DEFINITIONS: LazyLock<IndexMap<String, Definition>> = LazyLock::new(|| {
    FILES
        .iter()
        .flat_map(|(name, text)| {
            let File {
                variables,
                responses,
            } = read_file(name, text);
            responses
                .into_iter()
                .map(move |(key, response)| (key, response.define(&variables)))
        })
        .collect()
});

/// The files are part of the program, so the tests would already have found a broken one.
#[expect(clippy::panic, reason = "a test reads every file")]
fn read_file<T: for<'de> Deserialize<'de>>(name: &str, text: &str) -> T {
    serde_json::from_str(text).unwrap_or_else(|error| panic!("defaults/{name}.json: {error}"))
}

impl FileResponse {
    fn define(self, file_variables: &VariableGroup) -> Definition {
        let mut groups = vec![SHARED.variables["common"].clone()];
        let mut own = VariableGroup::new();
        for variable in self.variables {
            match variable {
                FileVariable::Own(variables) => own.extend(variables),
                FileVariable::Named(name) => match name.strip_prefix("...") {
                    Some(group) => {
                        // Groups stay in the order they're listed, around the message's own.
                        if !own.is_empty() {
                            groups.push(Arc::new(std::mem::take(&mut own)));
                        }
                        groups.push(SHARED.variables[group].clone());
                    }
                    None => {
                        let definition = file_variables[&name].clone();
                        own.insert(name, definition);
                    }
                },
            }
        }

        if !own.is_empty() {
            groups.push(Arc::new(own));
        }

        let mut template = self.default;
        template.values_mut().for_each(fill_blocks);

        Definition {
            label: self.label,
            kind: self.kind,
            format: self.format,
            variables: Variables::new(groups),
            template,
            attachments: self.attachments,
            compiled: OnceLock::new(),
        }
    }
}

/// Replaces entries such as `"...usage"` with the shared block they name.
fn fill_blocks(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for index in (0..items.len()).rev() {
                let block = items[index]
                    .as_str()
                    .and_then(|text| text.strip_prefix("..."));
                match block.and_then(|name| SHARED.blocks.get(name)) {
                    Some(block) => {
                        items.splice(index..=index, block.iter().cloned());
                    }
                    None => fill_blocks(&mut items[index]),
                }
            }
        }
        Value::Object(object) => object.values_mut().for_each(fill_blocks),
        _ => {}
    }
}

/// Every message by key, in the order the dashboard lists them.
pub fn definitions() -> &'static IndexMap<String, Definition> {
    &DEFINITIONS
}

pub fn definition(key: &str) -> Option<&'static Definition> {
    DEFINITIONS.get(key)
}

/// A shared group of variables, such as `common` or `target_member`.
pub fn variable_group(name: &str) -> Option<&'static Arc<VariableGroup>> {
    SHARED.variables.get(name)
}

/// Whether a message is changed by the user who gets it instead of by a server.
pub fn is_user_response(key: &str) -> bool {
    key == "highlights.notification"
}

/// Something a button or dropdown option can do.
///
/// A template marks a button or option with `$action`, and with `$target` when the action works on
/// something specific. Rendering turns these into a custom ID. Actions only depend on that ID and
/// on who clicked, so any message can use them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    /// Stored in templates, so it never changes.
    pub id: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    /// What the action works on: `user`, `message_report`, `ban_request` or `detection_case`.
    /// Empty when it only needs whoever clicked.
    pub target: Option<&'static str>,
    /// Whether a missing target means whoever clicked.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub target_defaults_to_clicker: bool,
    /// Where the action can go: on a `button`, on a dropdown `option`, or both.
    pub placements: &'static [&'static str],
    /// The heading the editor lists the action under.
    pub group: &'static str,
}

/// The start of the custom ID of a button that runs an action.
pub const ACTION_BUTTON_PREFIX: &str = "ta:";

/// The start of the custom ID of a dropdown whose options run actions.
pub const ACTION_SELECT_PREFIX: &str = "tas:";

/// Every action, in the order the editor lists them.
pub const ACTIONS: &[Action] = &[
    Action {
        id: "report.resolve",
        label: "Resolve report",
        description: "Marks the report as handled.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.disregard",
        label: "Disregard report",
        description: "Closes the report without action.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.delete_message",
        label: "Delete reported message",
        description: "Deletes the message that was reported.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.delete_reference",
        label: "Delete replied-to message",
        description: "Deletes the message the reported message replied to.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.warn",
        label: "Warn reported user",
        description: "Opens a form to warn the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.mute",
        label: "Mute reported user",
        description: "Opens a form to mute the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.kick",
        label: "Kick reported user",
        description: "Opens a form to kick the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "report.ban",
        label: "Ban reported user",
        description: "Opens a form to ban the reported user.",
        target: Some("message_report"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Message reports",
    },
    Action {
        id: "ban_request.accept",
        label: "Accept ban request",
        description: "Bans the user the request is about.",
        target: Some("ban_request"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Ban requests",
    },
    Action {
        id: "ban_request.deny",
        label: "Deny ban request",
        description: "Turns the request down, asking for a reason when required.",
        target: Some("ban_request"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Ban requests",
    },
    Action {
        id: "ban_request.disregard",
        label: "Disregard ban request",
        description: "Closes the request without a decision.",
        target: Some("ban_request"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "Ban requests",
    },
    Action {
        id: "case.confirm",
        label: "Confirm case",
        description: "Confirms an AI Auto Moderation case and runs what its flow proposed. A case whose alert can't show everything only deletes.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.dismiss",
        label: "Mark case as a false positive",
        description: "Closes the case and undoes what it did where it can.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.delete_messages",
        label: "Delete flagged messages",
        description: "Deletes every message the case flagged, as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.warn",
        label: "Warn flagged member",
        description: "Opens a form to warn the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.mute",
        label: "Mute flagged member",
        description: "Opens a form to mute the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.kick",
        label: "Kick flagged member",
        description: "Opens a form to kick the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "case.ban",
        label: "Ban flagged member",
        description: "Opens a form to ban the case's member as whoever clicked.",
        target: Some("detection_case"),
        target_defaults_to_clicker: false,
        placements: &["button", "option"],
        group: "AI Auto Moderation",
    },
    Action {
        id: "message.dismiss",
        label: "Dismiss",
        description: "Removes the message it's on. Only works on a message only the clicker can see, such as a reply to them.",
        target: None,
        target_defaults_to_clicker: false,
        placements: &["button"],
        group: "Messages",
    },
    Action {
        id: "user.info",
        label: "User info",
        description: "Shows details about a user. Without a user, shows whoever clicked.",
        target: Some("user"),
        target_defaults_to_clicker: true,
        placements: &["button", "option"],
        group: "Users",
    },
];

pub fn find_action(id: &str) -> Option<&'static Action> {
    ACTIONS.iter().find(|action| action.id == id)
}

impl Action {
    /// Whether this can be the action's target: a Discord ID for a user, and otherwise a record's
    /// ID, counted from 1 in each server.
    pub(crate) fn accepts(&self, target: &str) -> bool {
        if matches!(self.target, None | Some("user")) {
            return is_snowflake(target);
        }

        // `parse` alone would take a leading + or 0.
        target.starts_with(|digit: char| matches!(digit, '1'..='9'))
            && target.parse::<i32>().is_ok()
    }

    pub(crate) fn needs_target(&self) -> bool {
        self.target.is_some() && !self.target_defaults_to_clicker
    }
}

pub(crate) fn is_snowflake(text: &str) -> bool {
    (17..=20).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Reads the action and its target back from a button's custom ID or an option's value. The target
/// is empty when none was given.
pub fn decode_action(value: &str) -> Option<(&'static Action, &str)> {
    let mut parts = value
        .strip_prefix(ACTION_BUTTON_PREFIX)
        .unwrap_or(value)
        .split(':');
    let action = find_action(parts.next()?)?;

    Some((action, parts.next().unwrap_or_default()))
}

/// What a variable holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VariableType {
    Boolean,
    Number,
    String,
    /// A list of items, each with the properties in [`VariableDefinition::items`].
    Collection,
}

impl VariableType {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Boolean => "boolean",
            Self::Number => "number",
            Self::String => "string",
            Self::Collection => "collection",
        }
    }
}

/// One variable a template can use.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct VariableDefinition {
    #[serde(rename = "type")]
    pub kind: VariableType,
    /// What the editor says about it.
    pub description: String,
    /// The value previews show.
    pub example: Value,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub nullable: bool,
    #[serde(default, skip_serializing_if = "IndexMap::is_empty")]
    pub items: VariableGroup,
}

/// Variables by name, in the order the editor lists them.
pub type VariableGroup = IndexMap<String, Arc<VariableDefinition>>;

/// The variables one template can use. Groups are shared, since most messages offer the same ones.
#[derive(Clone, Debug, Default)]
pub struct Variables(Vec<Arc<VariableGroup>>);

impl Variables {
    /// Joins groups. A later group's variable replaces an earlier one with the same name.
    pub fn new(groups: Vec<Arc<VariableGroup>>) -> Self {
        Self(groups)
    }

    pub fn get(&self, name: &str) -> Option<&Arc<VariableDefinition>> {
        self.0.iter().rev().find_map(|group| group.get(name))
    }

    /// Every variable's name. One that's replaced comes up twice.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.0
            .iter()
            .flat_map(|group| group.keys().map(String::as_str))
    }

    /// Every variable, as one group.
    pub fn merged(&self) -> VariableGroup {
        let mut merged = VariableGroup::new();
        for group in &self.0 {
            merged.extend(
                group
                    .iter()
                    .map(|(name, definition)| (name.clone(), definition.clone())),
            );
        }

        merged
    }

    /// The values a preview shows.
    pub fn examples(&self) -> crate::Object {
        self.merged()
            .into_iter()
            .map(|(name, definition)| (name, definition.example.clone()))
            .collect()
    }
}
