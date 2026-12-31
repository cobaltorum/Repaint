//! The messages Repaint sends about a command, and what a server puts in their place.

use std::sync::{Arc, LazyLock};

use repaint_responses::{
    Compiled, Format, Kind, Object, TemplateError, VariableGroup, Variables, compile, definition,
    definitions, is_user_response,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::actions::template;
use crate::rules::{Rule, any_of, choices, strict_object, text};
use crate::variables::{shared_group, variable};

/// What a slash command that ends without a reply says.
pub static DONE_TEMPLATE: LazyLock<Value> =
    LazyLock::new(|| json!({ "content": "Done.", "allowed_mentions": { "parse": [] } }));

/// What a command says instead of one of Repaint's messages.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Message {
    /// Another of the server's messages, by its key.
    Response {
        response: String,
    },
    Template {
        template: Object,
    },
}

impl Message {
    pub(super) fn rule() -> Rule {
        any_of(vec![
            strict_object(vec![("response", text().trim().at_least(1).at_most(100))]),
            strict_object(vec![("template", template())]),
        ])
        .or_null()
    }
}

choices! {
    pub enum MessageKind {
        Missing = "missing",
        Invalid = "invalid",
        Cooldown = "cooldown",
        Failed = "failed",
        Done = "done",
        Denied = "denied",
        Expired = "expired",
        NotAllowed = "not_allowed",
        AlreadyPressed = "already_pressed",
    }
}

impl MessageKind {
    /// The server's message that's sent when the command has none of its own. A finished command
    /// just says "Done.".
    pub fn default_response(self) -> Option<&'static str> {
        Some(match self {
            Self::Missing => "command.missing_argument",
            Self::Invalid => "command.invalid_argument",
            Self::Cooldown => "command.cooldown",
            Self::Failed => "command.failed",
            Self::Denied => "command.permission_denied",
            Self::Expired => "command.prompt_expired",
            Self::NotAllowed => "command.prompt_not_allowed",
            Self::AlreadyPressed => "command.prompt_already_pressed",
            Self::Done => return None,
        })
    }

    pub fn variables(self) -> &'static Variables {
        static DONE: LazyLock<Variables> = LazyLock::new(|| {
            let name = variable("command_name", "The name of the command.", "review");
            Variables::new(vec![
                shared_group("common").clone(),
                shared_group("executor_member").clone(),
                Arc::new(VariableGroup::from_iter([name])),
            ])
        });
        match self.default_response().and_then(definition) {
            Some(definition) => &definition.variables,
            None => &DONE,
        }
    }

    /// Whether one of the server's messages can be sent instead, which needs it to use nothing
    /// that this message doesn't know.
    pub fn allows(self, response: &str) -> bool {
        !is_user_response(response)
            && definition(response).is_some_and(|definition| {
                let mut names = definition.variables.names();
                names.all(|name| self.variables().get(name).is_some())
            })
    }

    /// The keys and names of the server's messages that can be sent instead.
    pub fn responses(self) -> impl Iterator<Item = (&'static str, &'static str)> {
        definitions()
            .iter()
            .filter(move |(key, _)| self.allows(key))
            .map(|(key, definition)| (key.as_str(), definition.label.as_str()))
    }

    pub fn compile(self, template: &Object) -> Result<Compiled, TemplateError> {
        let kind = if self == Self::Done {
            Kind::Normal
        } else {
            Kind::Error
        };
        compile(template, self.variables(), kind, Format::Message, true)
    }
}
