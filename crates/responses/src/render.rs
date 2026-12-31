use std::borrow::Cow;
use std::sync::Arc;

use indexmap::IndexMap;
use repaint_text::{format_number, trim};
use serde_json::Value;
use thiserror::Error;

use crate::Object;
use crate::at;
use crate::compile::{Case, Compiled, Format, Node, Segment};
use crate::condition::Slot;
use crate::message::{self, Issue};
use crate::shorten::{is_longer, truncate};
use crate::variables::{VariableDefinition, VariableType};

/// The most characters a text response renders, so a file can't grow without bound.
pub const MAX_TEXT_LENGTH: usize = 1_000_000;

/// A rendered message.
#[derive(Clone, Debug, PartialEq)]
pub enum Rendered {
    Ready {
        body: Object,
        /// Whether a value was too long for Discord and was shortened, so the template's author can
        /// be told to add `truncate` there.
        shortened: bool,
    },
    Skipped(Skipped),
    Invalid(Issue),
}

/// The rendered text of a file.
#[derive(Clone, Debug, PartialEq)]
pub enum RenderedText {
    Ready(String),
    Skipped(Skipped),
    Invalid(Issue),
}

/// Why nothing is sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Skipped {
    Disabled,
    Empty,
}

/// Repaint's own mistake: a render without a variable the message declares, or with the wrong type.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum VariableError {
    #[error("is missing required variable \"{0}\".")]
    Missing(String),
    #[error("variable \"{0}\" is missing.")]
    MissingProperty(String),
    #[error("variable \"{0}\" does not accept null.")]
    Null(String),
    #[error("variable \"{0}\" must be {1}.")]
    WrongType(String, String),
}

/// The values a render reads.
pub(crate) struct Values<'a> {
    roots: Vec<&'a Value>,
    items: Vec<&'a Value>,
}

impl<'a> Values<'a> {
    pub(crate) fn get(&self, slot: Slot) -> &'a Value {
        match slot {
            Slot::Root(index) => self.roots[index],
            Slot::Item(index) => self.items[index],
        }
    }
}

impl Compiled {
    /// The variables it needs values for.
    pub fn variables(&self) -> &IndexMap<String, Arc<VariableDefinition>> {
        &self.variables
    }

    /// Fills the template in and checks the message against Discord's limits. Long values are
    /// shortened rather than stopping the whole message.
    pub fn render(&self, variables: &Object) -> Result<Rendered, VariableError> {
        if self.format == Format::Text {
            return Ok(Rendered::Invalid(Issue::new(
                "response.text_format",
                "A text response can't be sent as a message.",
                Vec::new(),
            )));
        }
        if !self.enabled {
            return Ok(Rendered::Skipped(Skipped::Disabled));
        }

        let mut body = self.fill(variables)?;
        let mut result = message::finish(&mut body);
        let mut shortened = false;

        // A message without variables is too long because its author wrote it so. They're told
        // instead, before it ever sends.
        if let Err(issue) = &result
            && issue.is_about_length()
            && !self.variables.is_empty()
            && message::shorten(&mut body)
        {
            shortened = true;
            result = message::finish(&mut body);
        }

        Ok(match result {
            Ok(true) => Rendered::Ready { body, shortened },
            Ok(false) => Rendered::Skipped(Skipped::Empty),
            Err(issue) => Rendered::Invalid(issue),
        })
    }

    /// Fills in the text of a file, joining its blocks with line breaks.
    pub fn render_text(&self, variables: &Object) -> Result<RenderedText, VariableError> {
        if self.format != Format::Text {
            return Ok(RenderedText::Invalid(Issue::new(
                "response.message_format",
                "A message response can't be rendered as text.",
                Vec::new(),
            )));
        }
        if !self.enabled {
            return Ok(RenderedText::Skipped(Skipped::Disabled));
        }

        let blocks = match self.fill(variables)?.shift_remove("content") {
            None => Vec::new(),
            Some(Value::Array(blocks)) => blocks,
            Some(block) => vec![block],
        };
        let Some(blocks) = blocks.iter().map(Value::as_str).collect::<Option<Vec<_>>>() else {
            return Ok(RenderedText::Invalid(Issue::new(
                "response.invalid_text",
                "Every block of a text response must render to text.",
                at!([], "content"),
            )));
        };

        let mut text = blocks.join("\n");
        if trim(&text).is_empty() {
            return Ok(RenderedText::Skipped(Skipped::Empty));
        }
        if is_longer(&text, MAX_TEXT_LENGTH) {
            let units: Vec<u16> = text.encode_utf16().take(MAX_TEXT_LENGTH).collect();
            text = String::from_utf16_lossy(&units)
                + "\n\n[Cut off: the file reached its 1,000,000-character limit.]";
        }
        Ok(RenderedText::Ready(text))
    }

    fn fill(&self, variables: &Object) -> Result<Object, VariableError> {
        let mut roots = Vec::with_capacity(self.variables.len());
        for (name, definition) in &self.variables {
            let value = variables
                .get(name)
                .ok_or_else(|| VariableError::Missing(name.clone()))?;
            check(definition, value, &|| name.clone())?;
            roots.push(value);
        }

        let mut values = Values {
            roots,
            items: vec![&Value::Null; self.item_slots],
        };
        Ok(self
            .fields
            .iter()
            .filter_map(|(key, node)| Some(((*key).to_owned(), node.render(&mut values)?)))
            .collect())
    }
}

/// Checks a value against its definition. `name` says where it is, and is only asked when it's
/// wrong.
fn check(
    definition: &VariableDefinition,
    value: &Value,
    name: &dyn Fn() -> String,
) -> Result<(), VariableError> {
    let is_right = match (definition.kind, value) {
        (VariableType::Collection, Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let item_name = || format!("{}[{index}]", name());
                let Value::Object(item) = item else {
                    return Err(VariableError::WrongType(
                        item_name(),
                        "an object".to_owned(),
                    ));
                };
                for (property, definition) in &definition.items {
                    let property_name = || format!("{}.{property}", item_name());
                    let value = item
                        .get(property)
                        .ok_or_else(|| VariableError::MissingProperty(property_name()))?;
                    check(definition, value, &property_name)?;
                }
            }
            true
        }
        (VariableType::Collection, _) => false,
        (_, Value::Null) if definition.nullable => true,
        (_, Value::Null) => return Err(VariableError::Null(name())),
        (VariableType::Boolean, Value::Bool(_))
        | (VariableType::Number, Value::Number(_))
        | (VariableType::String, Value::String(_)) => true,
        _ => false,
    };

    if is_right {
        return Ok(());
    }
    Err(VariableError::WrongType(
        name(),
        format!("a {}", definition.kind.name()),
    ))
}

impl Node {
    /// Fills one value in, or nothing when a condition leaves it out.
    fn render<'a>(&'a self, values: &mut Values<'a>) -> Option<Value> {
        Some(match self {
            Self::Literal(value) => value.clone(),
            Self::Text(segments) => {
                let mut text = String::new();
                write_segments(segments, values, &mut text);
                Value::String(text)
            }
            Self::Array(nodes) => {
                let mut rendered = Vec::with_capacity(nodes.len());
                for node in nodes {
                    match node.render(values) {
                        // A repeat's results become entries of the list it's in.
                        Some(Value::Array(items)) if matches!(node, Self::Each(_)) => {
                            rendered.extend(items);
                        }
                        Some(value) => rendered.push(value),
                        None => {}
                    }
                }
                Value::Array(rendered)
            }
            Self::Object(fields) => Value::Object(
                fields
                    .iter()
                    .filter_map(|(key, node)| Some((key.clone(), node.render(values)?)))
                    .collect(),
            ),
            Self::If {
                condition,
                then,
                otherwise,
            } => {
                let node = if condition.passes(values) {
                    Some(then)
                } else {
                    otherwise.as_ref()
                };
                return node?.render(values);
            }
            Self::Each(each) => {
                let list: &'a Value = values.get(each.list);
                let mut rendered = Vec::new();
                for item in list.as_array().into_iter().flatten() {
                    for (property, slot) in &each.properties {
                        values.items[*slot] = item.get(property).unwrap_or(&Value::Null);
                    }
                    rendered.extend(each.template.render(values));
                }

                match &each.separator {
                    None => Value::Array(rendered),
                    Some(separator) => {
                        let texts: Vec<_> = rendered.iter().filter_map(Value::as_str).collect();
                        Value::String(texts.join(separator))
                    }
                }
            }
        })
    }
}

fn write_segments(segments: &[Segment], values: &Values, output: &mut String) {
    for segment in segments {
        match segment {
            Segment::Literal(text) => output.push_str(text),
            Segment::Variable { slot, cases, limit } => {
                let mut text = to_text(values.get(*slot));
                for case in cases {
                    text = Cow::Owned(case.apply(&text));
                }
                match limit {
                    Some(limit) => output.push_str(&truncate(&text, *limit)),
                    None => output.push_str(&text),
                }
            }
            Segment::If {
                condition,
                then,
                otherwise,
            } => {
                write_segments(
                    if condition.passes(values) {
                        then
                    } else {
                        otherwise
                    },
                    values,
                    output,
                );
            }
        }
    }
}

/// Writes a variable as JavaScript does.
fn to_text(value: &Value) -> Cow<'_, str> {
    match value {
        Value::String(text) => Cow::Borrowed(text),
        Value::Number(number) => Cow::Owned(number.as_f64().map(format_number).unwrap_or_default()),
        Value::Bool(value) => Cow::Borrowed(if *value { "true" } else { "false" }),
        // Lists are refused when the template is compiled.
        Value::Null | Value::Array(_) | Value::Object(_) => Cow::Borrowed(""),
    }
}

impl Case {
    fn apply(self, text: &str) -> String {
        match self {
            Self::Lower => text.to_lowercase(),
            Self::Upper => text.to_uppercase(),
            Self::Capitalize => {
                let mut characters = text.chars();
                match characters.next() {
                    // JavaScript only sees half of a character this long, which has no uppercase.
                    Some(first) if first.len_utf16() == 1 => {
                        first.to_uppercase().collect::<String>() + characters.as_str()
                    }
                    _ => text.to_owned(),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::{Kind, Variables, compile};

    #[test]
    fn cuts_off_a_file_that_is_too_long() {
        let template = json!({ "content": ["a".repeat(MAX_TEXT_LENGTH), "b"] });
        let template = template.as_object().unwrap();
        let compiled = compile(
            template,
            &Variables::default(),
            Kind::Normal,
            Format::Text,
            true,
        )
        .unwrap();

        let RenderedText::Ready(text) = compiled.render_text(&Object::new()).unwrap() else {
            panic!("the file has text");
        };
        assert!(text.ends_with("a\n\n[Cut off: the file reached its 1,000,000-character limit.]"));
    }
}
