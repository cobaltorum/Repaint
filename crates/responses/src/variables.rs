use std::sync::Arc;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
