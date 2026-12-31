//! The messages Repaint sends until a server owner changes them.
//!
//! Each file in `defaults/` holds one feature's messages. Entries starting with `...` are filled in
//! from `shared.json`: groups of variables, and blocks that several messages show.

use std::sync::{Arc, LazyLock, OnceLock};

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::Value;

use crate::Object;
use crate::compile::{Compiled, Format, Kind, compile};
use crate::variables::{VariableGroup, Variables};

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
