//! Describes variables that only settings know about.

use std::sync::Arc;

use repaint_responses::{VariableDefinition, VariableGroup, VariableType, variable_group};
use serde_json::Value;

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
