use std::{borrow::Cow, sync::Arc};

use indexmap::IndexMap;
use repaint_text::{format_number, length, trim};
use serde_json::Value;
use thiserror::Error;

use crate::{
    Object, at,
    compile::{Case, Compiled, Format, Node, Segment, Slot},
    defaults::{VariableDefinition, VariableType},
    message::{self, Issue},
};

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

/// How far back a cut may move to land on a space instead of mid-word.
const WORD_BREAK_REACH: usize = 24;

/// How far back a cut checks for a mention, channel or custom emoji it would split.
const MARKUP_REACH: usize = 48;

/// The characters of role mentions a review card holds before the text it quotes gives up room.
const MENTION_ROOM: usize = 400;

/// The fewest characters a review card's quoted text keeps, however many roles it mentions.
const MIN_QUOTED: usize = 200;

/// Whether text is over a limit, counted as Discord does.
pub(crate) fn is_longer(text: &str, limit: usize) -> bool {
    // Text never has more UTF-16 units than bytes, so most text needs no counting.
    text.len() > limit && length(text) > limit
}

/// Shortens text to at most `limit` characters, ending it with how much was left out, such as
/// "… (1204 more characters)". The cut moves back to a nearby space so words stay whole, and never
/// splits an emoji or a mention like `<@123>`.
pub fn truncate(text: &str, limit: usize) -> String {
    if !is_longer(text, limit) {
        return text.to_owned();
    }

    let units: Vec<u16> = text.encode_utf16().collect();

    // The note grows by a digit as more is cut, so the cut settles in a few passes.
    let mut cut = limit;
    for _ in 0..4 {
        let hidden = units.len() - cut;
        let noun = if hidden == 1 {
            "character"
        } else {
            "characters"
        };
        let notice = format!("… ({hidden} more {noun})");
        let notice_length = length(&notice);
        if notice_length >= limit {
            break;
        }

        let room = limit - notice_length;
        if cut <= room {
            return String::from_utf16_lossy(&units[..cut]) + &notice;
        }

        cut = find_cut(&units, room, true);
    }

    // The limit is too small to fit the note, so the text ends with an ellipsis alone.
    let cut = find_cut(&units, limit.saturating_sub(1), false);

    String::from_utf16_lossy(&units[..cut]) + "…"
}

/// Picks where to cut so at most `max` units stay, without splitting an emoji or a mention.
fn find_cut(units: &[u16], max: usize, words: bool) -> usize {
    let mut cut = max;

    // A cut between the halves of an emoji would leave a broken character.
    if cut > 0 && (0xd800..=0xdbff).contains(&units[cut - 1]) {
        cut -= 1;
    }

    // A cut inside <@123>, <#123> or <:name:123> would leave raw markup behind.
    for index in (cut.saturating_sub(MARKUP_REACH)..cut).rev() {
        if units[index] == u16::from(b'>') {
            break;
        }
        if units[index] == u16::from(b'<') {
            if b"@#:at"
                .iter()
                .any(|&start| units.get(index + 1) == Some(&u16::from(start)))
            {
                cut = index;
            }
            break;
        }
    }

    let is_space = |unit: u16| b" \n\r\t".iter().any(|&space| unit == u16::from(space));

    if words {
        let reach = cut.saturating_sub(WORD_BREAK_REACH).max(1);
        if let Some(space) = (reach..=cut).rev().find(|&index| is_space(units[index])) {
            cut = space;
        }
    }

    while cut > 0 && is_space(units[cut - 1]) {
        cut -= 1;
    }

    if cut > 0 { cut } else { max }
}

/// Keeps `@everyone`, `@here` and role mentions in text a person wrote from pinging, by putting an
/// invisible character after the `@`. Messages that ping their notify roles allow role pings, so a
/// role mention left whole would ping too. User mentions are left alone.
pub fn break_mass_mentions(text: &str) -> String {
    let mut broken = String::with_capacity(text.len());
    let mut parts = text.split('@');
    broken.extend(parts.next());

    for part in parts {
        broken.push('@');
        let is_role = part
            .strip_prefix('&')
            .is_some_and(|id| id.starts_with(|digit: char| digit.is_ascii_digit()));
        if is_role || part.starts_with("everyone") || part.starts_with("here") {
            broken.push('\u{200b}');
        }
        broken.push_str(part);
    }

    broken
}

/// Shares one budget of characters among parts of a message, such as the messages a report card
/// quotes, since Discord limits a card's text as a whole. A short part keeps all of its text and
/// what it doesn't use goes to the longer ones, which are cut evenly to at most `most` each.
pub fn share_text_budget<const N: usize>(
    texts: [&str; N],
    budget: usize,
    most: usize,
) -> [String; N] {
    let mut order: [usize; N] = std::array::from_fn(|index| index);
    order.sort_by_key(|&index| length(texts[index]));

    let mut shared = texts.map(str::to_owned);
    let mut left = budget;
    for (position, index) in order.into_iter().enumerate() {
        let share = (left / (N - position)).min(most).max(1);
        shared[index] = truncate(texts[index], share);
        left = left.saturating_sub(length(&shared[index]));
    }

    shared
}

/// Narrows a review card's budget for quoted text so a long list of role mentions still fits.
pub fn fit_quoted_budget(budget: usize, mention_length: usize) -> usize {
    budget
        .saturating_sub(mention_length.saturating_sub(MENTION_ROOM))
        .max(MIN_QUOTED)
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
