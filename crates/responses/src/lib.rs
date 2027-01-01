//! The messages Repaint sends, and the template language server owners edit them in.
//!
//! [`compile`] checks a template and prepares it once. [`Compiled::render`] fills it in and checks
//! the result against Discord's limits, so a message that renders can be sent.

mod compile;
mod defaults;
mod message;
mod render;

pub use compile::{Compiled, Format, Kind, TemplateError, compile};
pub use defaults::{
    ACTION_BUTTON_PREFIX, ACTION_SELECT_PREFIX, ACTIONS, Action, Attachment, Definition,
    VariableDefinition, VariableGroup, VariableType, Variables, decode_action, definition,
    definitions, find_action, is_user_response, variable_group,
};
pub use message::{Issue, uses_components_v2, with_control_rows};
pub use render::{
    MAX_TEXT_LENGTH, Rendered, RenderedText, Skipped, VariableError, break_mass_mentions,
    fit_quoted_budget, share_text_budget, truncate,
};
use serde::Serialize;

/// The fields of a Discord message.
pub type Object = serde_json::Map<String, serde_json::Value>;

/// One step on the way to a value inside a template or message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum PathPart {
    Index(usize),
    Key(String),
}

impl From<usize> for PathPart {
    fn from(index: usize) -> Self {
        Self::Index(index)
    }
}

impl From<&str> for PathPart {
    fn from(key: &str) -> Self {
        Self::Key(key.to_owned())
    }
}

/// Extends a path with more steps.
macro_rules! at {
    ($base:expr $(, $part:expr)* $(,)?) => {{
        #[allow(unused_mut)]
        let mut path: Vec<$crate::PathPart> = $base.to_vec();
        $(path.push($part.into());)*
        path
    }};
}
pub(crate) use at;
