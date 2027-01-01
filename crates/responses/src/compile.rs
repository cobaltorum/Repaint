//! Checks templates and prepares them, with the conditions in them.

use std::sync::Arc;

use indexmap::IndexMap;
use repaint_text::{is_whitespace, length, trim};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use crate::{
    Object, PathPart, at,
    defaults::{VariableDefinition, VariableGroup, VariableType, Variables, find_action},
    render::{Values, is_longer},
};

const MAX_DEPTH: usize = 64;
const MAX_INLINE_DEPTH: usize = 32;

/// The longest `truncate` limit. No single Discord message field holds more than this.
const MAX_TRUNCATE_LIMIT: usize = 6_000;

/// Whether a message says something worked or something went wrong.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Normal,
    Error,
}

/// What a template renders to.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Message,
    /// The text of a file. The template is `{ "content": [block, ...] }`.
    Text,
}

/// Why a template can't be used, written for whoever is editing it.
#[derive(Debug, Error, PartialEq)]
#[error("{message}")]
pub struct TemplateError {
    pub message: String,
    pub path: Vec<PathPart>,
}

/// A template that passed every check and is ready to fill in.
#[derive(Debug)]
pub struct Compiled {
    pub kind: Kind,
    pub enabled: bool,
    pub format: Format,
    /// The variables the template uses, by the slot they were given.
    pub(crate) variables: IndexMap<String, Arc<VariableDefinition>>,
    /// How many item properties its repeats use at once.
    pub(crate) item_slots: usize,
    pub(crate) fields: Vec<(&'static str, Node)>,
}

#[derive(Debug)]
pub(crate) enum Node {
    Literal(Value),
    Text(Vec<Segment>),
    Array(Vec<Node>),
    Object(Vec<(String, Node)>),
    If {
        condition: Condition,
        then: Box<Node>,
        otherwise: Option<Box<Node>>,
    },
    Each(Each),
}

/// Repeats a template for every item of a list.
#[derive(Debug)]
pub(crate) struct Each {
    pub(crate) list: Slot,
    /// The item properties the template uses, and the slot each one goes in.
    pub(crate) properties: Vec<(String, usize)>,
    pub(crate) template: Box<Node>,
    /// What goes between repeated text. Without one the results are a list.
    pub(crate) separator: Option<String>,
}

#[derive(Debug)]
pub(crate) enum Segment {
    Literal(String),
    Variable {
        slot: Slot,
        cases: Vec<Case>,
        limit: Option<usize>,
    },
    If {
        condition: Condition,
        then: Vec<Segment>,
        otherwise: Vec<Segment>,
    },
}

/// How a variable's letters change.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Case {
    Lower,
    Upper,
    Capitalize,
}

/// The item of one repeat, while its template is being compiled.
struct Scope<'v> {
    alias: String,
    properties: &'v VariableGroup,
    used: Vec<(String, usize)>,
}

pub(crate) struct Compiler<'v> {
    available: &'v Variables,
    used: IndexMap<String, Arc<VariableDefinition>>,
    /// The repeats around the current value, outermost first.
    scopes: Vec<Scope<'v>>,
    /// Every repeat in a template numbers its item properties from this one count, so an inner
    /// item can sit beside the outer ones.
    item_slots: usize,
    path: Vec<PathPart>,
}

/// Checks a template and prepares it to be rendered many times.
pub fn compile(
    template: &Object,
    variables: &Variables,
    kind: Kind,
    format: Format,
    enabled: bool,
) -> Result<Compiled, TemplateError> {
    let mut compiler = Compiler {
        available: variables,
        used: IndexMap::new(),
        scopes: Vec::new(),
        item_slots: 0,
        path: Vec::new(),
    };

    for key in template.keys() {
        let message = match format {
            Format::Text if key != "content" => {
                format!("A text response only has content, not \"{key}\".")
            }
            Format::Message
                if ![
                    "allowed_mentions",
                    "components",
                    "content",
                    "embeds",
                    "flags",
                ]
                .contains(&key.as_str()) =>
            {
                format!("Unknown response body property \"{key}\".")
            }
            _ => continue,
        };

        return Err(TemplateError {
            message,
            path: vec![key.as_str().into()],
        });
    }

    // Left out, Discord would ping everything mentioned, so a message pings nobody until it says.
    let nobody = json!({ "parse": [] });
    let mentions = template
        .get("allowed_mentions")
        .filter(|mentions| !mentions.is_null());

    let mut fields = Vec::new();
    for (key, value) in [
        ("allowed_mentions", mentions.or(Some(&nobody))),
        ("components", template.get("components")),
        ("content", template.get("content")),
        ("embeds", template.get("embeds")),
        ("flags", template.get("flags")),
    ] {
        if let Some(value) = value {
            fields.push((key, compiler.within(key, |compiler| compiler.value(value))?));
        }
    }

    Ok(Compiled {
        kind,
        enabled,
        format,
        variables: compiler.used,
        item_slots: compiler.item_slots,
        fields,
    })
}

impl<'v> Compiler<'v> {
    /// Finds a variable, giving it a slot the first time it's used.
    pub(crate) fn resolve(&mut self, name: &str) -> Option<(Slot, &'v Arc<VariableDefinition>)> {
        // The innermost repeat goes first, so one that reuses an outer repeat's name wins.
        for scope in self.scopes.iter_mut().rev() {
            let Some(property) = name
                .strip_prefix(scope.alias.as_str())
                .and_then(|rest| rest.strip_prefix('.'))
            else {
                continue;
            };

            let definition = scope
                .properties
                .get(property)
                .filter(|_| !property.contains('.'))?;
            let slot = match scope.used.iter().find(|(used, _)| used == property) {
                Some((_, slot)) => *slot,
                None => {
                    let slot = self.item_slots;
                    self.item_slots += 1;
                    scope.used.push((property.to_owned(), slot));
                    slot
                }
            };

            return Some((Slot::Item(slot), definition));
        }

        let definition = self.available.get(name)?;
        let index = match self.used.get_index_of(name) {
            Some(index) => index,
            None => self.used.insert_full(name.to_owned(), definition.clone()).0,
        };

        Some((Slot::Root(index), definition))
    }

    pub(crate) fn fail<T>(&self, message: impl Into<String>) -> Result<T, TemplateError> {
        Err(TemplateError {
            message: message.into(),
            path: self.path.clone(),
        })
    }

    fn fail_at<T>(&self, key: &str, message: impl Into<String>) -> Result<T, TemplateError> {
        Err(TemplateError {
            message: message.into(),
            path: at!(self.path, key),
        })
    }

    /// Runs one step deeper in the template, so errors name the right place.
    fn within<T>(
        &mut self,
        part: impl Into<PathPart>,
        step: impl FnOnce(&mut Self) -> Result<T, TemplateError>,
    ) -> Result<T, TemplateError> {
        self.path.push(part.into());
        let result = step(self)?;
        self.path.pop();
        Ok(result)
    }

    fn value(&mut self, value: &Value) -> Result<Node, TemplateError> {
        if self.path.len() > MAX_DEPTH {
            return self.fail(format!(
                "Response templates cannot exceed {MAX_DEPTH} nested values."
            ));
        }

        let object = match value {
            Value::String(text) => return self.text(text),
            Value::Array(items) => {
                let items = items
                    .iter()
                    .enumerate()
                    .map(|(index, item)| self.within(index, |compiler| compiler.value(item)))
                    .collect::<Result<_, _>>()?;
                return Ok(Node::Array(items));
            }
            Value::Object(object) => object,
            literal => return Ok(Node::Literal(literal.clone())),
        };

        if is_each(object) {
            return self.each(object);
        }
        if is_if(object) {
            return self.structural_if(object);
        }

        if object.contains_key("$action") {
            self.check_action(object)?;
        }

        let mut fields = object
            .iter()
            .map(|(key, child)| {
                let node = self.within(key.as_str(), |compiler| compiler.value(child))?;
                Ok((key.clone(), node))
            })
            .collect::<Result<Vec<_>, _>>()?;

        // The TypeScript version renders fixed fields first, which decides which of two mistakes a
        // diagnostic names.
        fields.sort_by_key(|(_, node)| !matches!(node, Node::Literal(_)));

        Ok(Node::Object(fields))
    }

    fn check_action(&self, object: &Object) -> Result<(), TemplateError> {
        let id = match object.get("$action") {
            Some(Value::String(id)) if !id.contains("${") && !id.contains("{{") => id,
            _ => {
                return self.fail_at(
                    "$action",
                    "An action must be written out, not built from variables.",
                );
            }
        };
        let Some(action) = find_action(id) else {
            return self.fail_at("$action", format!("\"{id}\" isn't a known action."));
        };

        let has_target = match object.get("$target") {
            None => false,
            Some(Value::String(target)) => !target.is_empty(),
            Some(_) => return self.fail_at("$target", "An action's target must be text."),
        };
        if let Some(target) = action.target
            && action.needs_target()
            && !has_target
        {
            let target = target.replace('_', " ");
            return self.fail_at(
                "$target",
                format!(
                    "\"{}\" needs to know which {target} it's for.",
                    action.label
                ),
            );
        }

        Ok(())
    }

    fn each(&mut self, object: &Object) -> Result<Node, TemplateError> {
        if let Some(key) = object
            .keys()
            .find(|key| !["$each", "$as", "$template", "$separator"].contains(&key.as_str()))
        {
            return self.fail_at(key, format!("Unknown structural loop property \"{key}\"."));
        }

        let Some(name) = object
            .get("$each")
            .and_then(Value::as_str)
            .filter(|name| is_variable_name(name))
        else {
            return self.fail_at(
                "$each",
                "A structural loop requires a valid $each collection variable name.",
            );
        };
        let Some(alias) = object
            .get("$as")
            .and_then(Value::as_str)
            .filter(|alias| is_alias(alias))
        else {
            return self.fail_at("$as", "A structural loop requires a valid $as alias.");
        };
        let Some(template) = object.get("$template") else {
            return self.fail_at("$template", "A structural loop requires a $template value.");
        };

        let separator = match object.get("$separator") {
            None => None,
            Some(Value::String(separator)) => Some(separator.clone()),
            Some(_) => {
                return self.fail_at(
                    "$separator",
                    "A structural loop $separator must be a string.",
                );
            }
        };

        let Some((list, definition)) = self.resolve(name) else {
            return self.fail_at("$each", format!("Unknown response variable \"{name}\"."));
        };

        // Repeating a whole list inside another would multiply the work by its length at every level.
        if !self.scopes.is_empty() && matches!(list, Slot::Root(_)) {
            return self.fail_at(
                "$each",
                "Inside a repeat, only a list belonging to the item can be repeated.",
            );
        }
        if definition.kind != VariableType::Collection {
            return self.fail_at(
                "$each",
                format!("Response variable \"{name}\" is not a collection."),
            );
        }

        let shape = Shape::of(Some(template), 0);
        if !matches!(shape, Shape::Text | Shape::Object) {
            return self.fail_at(
                "$template",
                "A structural loop template must produce a string or object.",
            );
        }
        if shape != Shape::Text && separator.is_some() {
            return self.fail_at(
                "$separator",
                "A structural loop $separator can only be used with string templates.",
            );
        }

        self.scopes.push(Scope {
            alias: alias.to_owned(),
            properties: &definition.items,
            used: Vec::new(),
        });
        let template = self.within("$template", |compiler| compiler.value(template))?;
        let properties = self
            .scopes
            .pop()
            .map(|scope| scope.used)
            .unwrap_or_default();

        Ok(Node::Each(Each {
            list,
            properties,
            template: Box::new(template),
            separator: (shape == Shape::Text).then(|| separator.unwrap_or_default()),
        }))
    }

    fn structural_if(&mut self, object: &Object) -> Result<Node, TemplateError> {
        if let Some(key) = object
            .keys()
            .find(|key| !["$if", "$then", "$else"].contains(&key.as_str()))
        {
            return self.fail_at(
                key,
                format!("Unknown structural conditional property \"{key}\"."),
            );
        }
        let Some(then) = object.get("$then") else {
            return self.fail_at("$then", "A structural conditional requires a $then value.");
        };

        let otherwise = object.get("$else");

        let condition =
            self.within("$if", |compiler| Parser::parse(compiler, object.get("$if")))?;
        if otherwise.is_some() && Shape::of(Some(then), 0) != Shape::of(otherwise, 0) {
            return self
                .fail("A structural conditional must use the same value type in both branches.");
        }

        let then = Box::new(self.within("$then", |compiler| compiler.value(then))?);
        let otherwise = otherwise
            .map(|value| {
                self.within("$else", |compiler| compiler.value(value))
                    .map(Box::new)
            })
            .transpose()?;

        Ok(Node::If {
            condition,
            then,
            otherwise,
        })
    }

    fn text(&mut self, text: &str) -> Result<Node, TemplateError> {
        let mut rest = text;
        let (mut segments, end) = self.segments(&mut rest, 0)?;
        if let Some(end) = end {
            return self.fail(format!(
                "Response template contains an unmatched {{{{{end}}}}} token."
            ));
        }

        Ok(match segments.as_mut_slice() {
            [] => Node::Literal(Value::String(String::new())),
            [Segment::Literal(text)] => Node::Literal(Value::String(std::mem::take(text))),
            _ => Node::Text(segments),
        })
    }

    /// Reads text up to the `{{else}}` or `{{/if}}` that ends it, and says which one did.
    fn segments(
        &mut self,
        rest: &mut &str,
        depth: usize,
    ) -> Result<(Vec<Segment>, Option<&'static str>), TemplateError> {
        if depth > MAX_INLINE_DEPTH {
            return self.fail(format!(
                "Inline conditions cannot exceed {MAX_INLINE_DEPTH} nested blocks."
            ));
        }

        let mut segments = Vec::new();
        loop {
            let token = rest
                .match_indices(['$', '{'])
                .map(|(index, _)| index)
                .find(|&index| {
                    ["${", "{{#if", "{{else", "{{/if"]
                        .iter()
                        .any(|token| rest[index..].starts_with(token))
                })
                .unwrap_or(rest.len());

            if token > 0 {
                segments.push(Segment::Literal(rest[..token].to_owned()));
                *rest = &rest[token..];
            }

            if rest.is_empty() {
                return Ok((segments, None));
            } else if let Some(after) = rest.strip_prefix("${") {
                let Some((token, after)) = after.split_once('}') else {
                    return self.fail("Response template contains an unclosed variable token.");
                };
                segments.push(self.variable(token)?);
                *rest = after;
            } else if let Some(after) = rest.strip_prefix("{{#if") {
                *rest = after;
                segments.push(self.inline_if(rest, depth)?);
            } else if let Some(after) = rest.strip_prefix("{{else}}") {
                *rest = after;
                return Ok((segments, Some("else")));
            } else if let Some(after) = rest.strip_prefix("{{/if}}") {
                *rest = after;
                return Ok((segments, Some("end")));
            } else {
                return self.fail("Response template contains a malformed conditional token.");
            }
        }
    }

    /// Reads an inline condition and its blocks, from right after `{{#if`.
    fn inline_if(&mut self, rest: &mut &str, depth: usize) -> Result<Segment, TemplateError> {
        const UNCLOSED: &str = "Response template contains an unclosed {{#if}} block.";

        if !rest.starts_with([' ', '\n', '\r', '\t']) {
            return self.fail("Response template contains a malformed {{#if}} token.");
        }
        let Some(end) = inline_end(rest) else {
            return self.fail("Response template contains an unclosed {{#if}} token.");
        };

        let condition = Parser::parse_inline(self, repaint_text::trim(&rest[..end]))?;
        *rest = &rest[end + 2..];

        let (then, end) = self.segments(rest, depth + 1)?;
        let otherwise = match end {
            None => return self.fail(UNCLOSED),
            Some("else") => match self.segments(rest, depth + 1)? {
                (otherwise, Some("end")) => otherwise,
                _ => return self.fail(UNCLOSED),
            },
            Some(_) => Vec::new(),
        };

        Ok(Segment::If {
            condition,
            then,
            otherwise,
        })
    }

    /// Reads what's between `${` and `}`, such as `reason|truncate:512`.
    fn variable(&mut self, token: &str) -> Result<Segment, TemplateError> {
        let mut parts = token.split('|').map(repaint_text::trim);
        let name = parts.next().unwrap_or_default();

        if !is_variable_name(name) {
            return self.fail(format!("Invalid response variable name \"{name}\"."));
        }
        let Some((slot, definition)) = self.resolve(name) else {
            return self.fail(format!("Unknown response variable \"{name}\"."));
        };
        if definition.kind == VariableType::Collection {
            return self.fail(format!(
                "Collection response variable \"{name}\" can only be used by $each."
            ));
        }

        let mut cases = Vec::new();
        let mut limit = None;
        for part in parts {
            let (name, argument) = match part.split_once(':') {
                Some((name, argument)) => {
                    (repaint_text::trim(name), Some(repaint_text::trim(argument)))
                }
                None => (part, None),
            };

            if name == "truncate" {
                if limit.is_some() {
                    return self.fail(
                        "A variable can only be truncated once. Keep the shorter \"truncate\".",
                    );
                }

                let digits = argument.filter(|digits| {
                    !digits.is_empty() && digits.bytes().all(|digit| digit.is_ascii_digit())
                });
                let Some(digits) = digits else {
                    return self.fail(
                        "\"truncate\" needs a length, such as ${message_content|truncate:512}.",
                    );
                };

                limit = match digits.parse() {
                    Ok(limit @ 1..=MAX_TRUNCATE_LIMIT) => Some(limit),
                    _ => return self.fail("\"truncate\" needs a length from 1 to 6,000."),
                };
                continue;
            }

            if argument.is_some() {
                return self.fail(format!("The \"{name}\" transform doesn't take a value."));
            }

            cases.push(match name {
                "lower" => Case::Lower,
                "upper" => Case::Upper,
                "capitalize" => Case::Capitalize,
                _ => return self.fail(format!("Unknown response variable transform \"{name}\".")),
            });
        }

        Ok(Segment::Variable { slot, cases, limit })
    }
}

/// What a template value turns into, whichever way its conditions go.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Shape {
    Missing,
    Null,
    Boolean,
    Number,
    Text,
    Array,
    Object,
    /// It depends on a condition.
    Mixed,
}

impl Shape {
    fn of(value: Option<&Value>, depth: usize) -> Self {
        let object = match value {
            None => return Self::Missing,
            Some(Value::Null) => return Self::Null,
            Some(Value::Bool(_)) => return Self::Boolean,
            Some(Value::Number(_)) => return Self::Number,
            Some(Value::String(_)) => return Self::Text,
            Some(Value::Array(_)) => return Self::Array,
            Some(Value::Object(object)) => object,
        };

        // Deeper templates are refused when they're compiled, so this needn't look further.
        if depth > MAX_DEPTH {
            return Self::Object;
        }

        if let Some(then) = object.get("$then") {
            let then = Self::of(Some(then), depth + 1);
            return match object.get("$else") {
                Some(otherwise) if Self::of(Some(otherwise), depth + 1) != then => Self::Mixed,
                _ => then,
            };
        }

        // A repeat of text renders text, so it can be another repeat's text.
        if is_each(object) && Self::of(object.get("$template"), depth + 1) == Self::Text {
            return Self::Text;
        }

        Self::Object
    }
}

fn is_each(object: &Object) -> bool {
    ["$each", "$as", "$template", "$separator"]
        .iter()
        .any(|key| object.contains_key(*key))
}

fn is_if(object: &Object) -> bool {
    ["$if", "$then", "$else"]
        .iter()
        .any(|key| object.contains_key(*key))
}

fn is_variable_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_'))
}

fn is_alias(alias: &str) -> bool {
    !alias.is_empty()
        && !alias.starts_with(|first: char| first.is_ascii_digit())
        && alias
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

const MAX_LENGTH: usize = 2048;
const MAX_OPERATIONS: usize = 128;
const MAX_CONDITION_DEPTH: usize = 16;

/// Where a variable's value is while rendering.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Slot {
    /// A variable given to the render.
    Root(usize),
    /// A property of an item being repeated.
    Item(usize),
}

#[derive(Debug)]
pub(crate) enum Condition {
    Value(Operand),
    Not(Box<Condition>),
    All(Vec<Condition>),
    Any(Vec<Condition>),
    Compare {
        left: Operand,
        operator: Operator,
        right: Operand,
    },
}

#[derive(Debug)]
pub(crate) enum Operand {
    Literal(Value),
    Variable(Slot),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Operator {
    Equal,
    NotEqual,
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
    Contains,
    StartsWith,
    EndsWith,
}

/// Operators by the name structured conditions give them.
const OPERATORS: [(&str, Operator); 9] = [
    ("eq", Operator::Equal),
    ("ne", Operator::NotEqual),
    ("lt", Operator::Less),
    ("lte", Operator::LessOrEqual),
    ("gt", Operator::Greater),
    ("gte", Operator::GreaterOrEqual),
    ("contains", Operator::Contains),
    ("starts_with", Operator::StartsWith),
    ("ends_with", Operator::EndsWith),
];

/// Operators as expressions write them, longest first.
const SYMBOLS: [(&str, Operator); 6] = [
    ("==", Operator::Equal),
    ("!=", Operator::NotEqual),
    ("<=", Operator::LessOrEqual),
    (">=", Operator::GreaterOrEqual),
    ("<", Operator::Less),
    (">", Operator::Greater),
];

impl Condition {
    /// Whether the condition passes. Missing values never pass an ordering or text check.
    pub(crate) fn passes(&self, values: &Values) -> bool {
        match self {
            Self::Value(operand) => match operand.value(values) {
                Value::String(text) => !trim(text).is_empty(),
                value => is_truthy(value),
            },
            Self::Not(condition) => !condition.passes(values),
            Self::All(conditions) => conditions.iter().all(|condition| condition.passes(values)),
            Self::Any(conditions) => conditions.iter().any(|condition| condition.passes(values)),
            Self::Compare {
                left,
                operator,
                right,
            } => operator.compare(left.value(values), right.value(values)),
        }
    }
}

impl Operand {
    fn value<'a>(&'a self, values: &Values<'a>) -> &'a Value {
        match self {
            Self::Literal(value) => value,
            Self::Variable(slot) => values.get(*slot),
        }
    }
}

impl Operator {
    fn compare(self, left: &Value, right: &Value) -> bool {
        match self {
            Self::Equal => is_same(left, right),
            Self::NotEqual => !is_same(left, right),
            Self::Less | Self::LessOrEqual | Self::Greater | Self::GreaterOrEqual => {
                let (Some(left), Some(right)) = (left.as_f64(), right.as_f64()) else {
                    return false;
                };

                match self {
                    Self::Less => left < right,
                    Self::LessOrEqual => left <= right,
                    Self::Greater => left > right,
                    _ => left >= right,
                }
            }
            Self::Contains | Self::StartsWith | Self::EndsWith => {
                let (Some(left), Some(right)) = (left.as_str(), right.as_str()) else {
                    return false;
                };
                match self {
                    Self::Contains => left.contains(right),
                    Self::StartsWith => left.starts_with(right),
                    _ => left.ends_with(right),
                }
            }
        }
    }
}

/// Whether JavaScript would treat the value as true in an `if`.
pub(crate) fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Compares two values as JavaScript's `===` does, where 1 and 1.0 are the same number.
fn is_same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        _ => left == right,
    }
}

/// Finds the `}}` that ends an inline condition, skipping any inside quotes. The text starts right
/// after `{{#if`.
pub(crate) fn inline_end(text: &str) -> Option<usize> {
    let mut quote = None;
    let mut counted = 0;
    let mut characters = text.char_indices();

    while let Some((index, character)) = characters.next() {
        if counted > MAX_LENGTH {
            return None;
        }

        counted += character.len_utf16();

        match quote {
            Some(_) if character == '\\' => {
                counted += characters
                    .next()
                    .map_or(0, |(_, escaped)| escaped.len_utf16());
            }
            Some(open) if character == open => quote = None,
            Some(_) => {}
            None if matches!(character, '"' | '\'') => quote = Some(character),
            None if text[index..].starts_with("}}") => return Some(index),
            None => {}
        }
    }

    None
}

/// An operand and the type it was declared with, or none for `null`.
type TypedOperand = (Operand, Option<VariableType>);

/// Checks one condition. Expressions are only compared, never run.
pub(crate) struct Parser<'p, 'v, 't> {
    compiler: &'p mut Compiler<'v>,
    operations: usize,
    /// What's left of the expression being read.
    rest: &'t str,
}

type Parsed<T> = Result<T, TemplateError>;

impl<'p, 'v, 't> Parser<'p, 'v, 't> {
    pub(crate) fn parse(
        compiler: &'p mut Compiler<'v>,
        condition: Option<&'t Value>,
    ) -> Parsed<Condition> {
        Self {
            compiler,
            operations: 0,
            rest: "",
        }
        .condition(condition, 0)
    }

    /// Parses the condition of an `{{#if}}`.
    pub(crate) fn parse_inline(compiler: &'p mut Compiler<'v>, text: &'t str) -> Parsed<Condition> {
        Self {
            compiler,
            operations: 0,
            rest: "",
        }
        .expression(text, 0)
    }

    fn condition(&mut self, value: Option<&'t Value>, depth: usize) -> Parsed<Condition> {
        self.check_depth(depth)?;

        let condition = match value {
            Some(Value::String(text)) => return self.expression(text, depth),
            Some(Value::Object(condition)) => condition,
            _ => return self.fail("Expected a condition expression or object."),
        };

        for kind in ["all", "any"] {
            let Some(entries) = condition.get(kind) else {
                continue;
            };

            let entries = match entries {
                Value::Array(entries)
                    if condition.len() == 1 && (1..=MAX_OPERATIONS).contains(&entries.len()) =>
                {
                    entries
                }
                _ => {
                    return self.fail(format!(
                        "{kind} requires a non-empty array of at most {MAX_OPERATIONS} conditions."
                    ));
                }
            };

            let conditions = entries
                .iter()
                .map(|entry| self.condition(Some(entry), depth + 1))
                .collect::<Parsed<Vec<_>>>()?;

            return self.count(match kind {
                "all" => Condition::All(conditions),
                _ => Condition::Any(conditions),
            });
        }

        if let Some(inner) = condition.get("not") {
            if condition.len() != 1 {
                return self.fail("not accepts only one condition.");
            }
            let inner = self.condition(Some(inner), depth + 1)?;
            return self.count(Condition::Not(Box::new(inner)));
        }

        let (3, Some(left), Some(operator), Some(right)) = (
            condition.len(),
            condition.get("left"),
            condition.get("operator"),
            condition.get("right"),
        ) else {
            return self.fail("A comparison requires left, operator, and right.");
        };
        let Some(&(_, operator)) = OPERATORS.iter().find(|(name, _)| operator == name) else {
            return self.fail("Unknown condition operator.");
        };

        let left = self.structured_operand(left)?;
        let right = self.structured_operand(right)?;

        self.comparison(left, operator, right)
    }

    fn expression(&mut self, text: &'t str, depth: usize) -> Parsed<Condition> {
        if trim(text).is_empty() || is_longer(text, MAX_LENGTH) {
            return self.fail(format!(
                "Conditions must contain 1–{MAX_LENGTH} characters."
            ));
        }

        self.rest = text;
        let condition = self.either(depth)?;
        self.skip_whitespace();
        if !self.rest.is_empty() {
            return self.fail("Unexpected text in condition.");
        }

        Ok(condition)
    }

    /// Reads conditions joined by `||`, which binds looser than `&&`.
    fn either(&mut self, depth: usize) -> Parsed<Condition> {
        let first = self.both(depth)?;
        if !self.take("||") {
            return Ok(first);
        }

        let mut conditions = vec![first, self.both(depth)?];
        while self.take("||") {
            conditions.push(self.both(depth)?);
        }

        self.count(Condition::Any(conditions))
    }

    fn both(&mut self, depth: usize) -> Parsed<Condition> {
        let first = self.single(depth)?;
        if !self.take("&&") {
            return Ok(first);
        }

        let mut conditions = vec![first, self.single(depth)?];
        while self.take("&&") {
            conditions.push(self.single(depth)?);
        }

        self.count(Condition::All(conditions))
    }

    fn single(&mut self, depth: usize) -> Parsed<Condition> {
        self.check_depth(depth)?;

        if self.take("!") {
            let inner = self.single(depth + 1)?;
            return self.count(Condition::Not(Box::new(inner)));
        }
        if self.take("(") {
            let inner = self.either(depth + 1)?;
            if !self.take(")") {
                return self.fail("Expected a closing parenthesis.");
            }
            return Ok(inner);
        }

        self.skip_whitespace();
        if let Some(operator) = self.take_call() {
            let left = self.operand()?;
            if !self.take(",") {
                return self.fail("Text checks require two operands separated by a comma.");
            }

            let right = self.operand()?;
            if !self.take(")") {
                return self.fail("Expected a closing parenthesis after the text check.");
            }

            return self.comparison(left, operator, right);
        }

        let left = self.operand()?;
        for (symbol, operator) in SYMBOLS {
            if self.take(symbol) {
                let right = self.operand()?;
                return self.comparison(left, operator, right);
            }
        }

        self.count(Condition::Value(left.0))
    }

    /// Takes the name and opening parenthesis of a text check, such as `contains(`.
    fn take_call(&mut self) -> Option<Operator> {
        let (operator, after) = OPERATORS[6..].iter().find_map(|(name, operator)| {
            let after = self.rest.strip_prefix(name)?;
            Some((
                *operator,
                after
                    .trim_start_matches(is_whitespace)
                    .strip_prefix('(')?
                    .len(),
            ))
        })?;

        self.advance(self.rest.len() - after);
        Some(operator)
    }

    fn operand(&mut self) -> Parsed<TypedOperand> {
        self.skip_whitespace();

        if let Some(quote) = self
            .rest
            .chars()
            .next()
            .filter(|first| matches!(first, '"' | '\''))
        {
            let text = self.quoted(quote)?;
            return self.literal(Value::String(text));
        }

        let digits = number_length(self.rest);
        if digits > 0 {
            let number: f64 = self.rest[..digits].parse().unwrap_or(f64::INFINITY);
            self.advance(digits);
            return match serde_json::Number::from_f64(number) {
                Some(number) => self.literal(Value::Number(number)),
                None => self.fail("Condition numbers must be finite."),
            };
        }

        let name = &self.rest[..name_length(self.rest)];
        self.advance(name.len());

        match name {
            "" => self.fail("Expected a variable, quoted string, number, boolean, or null."),
            "true" => self.literal(Value::Bool(true)),
            "false" => self.literal(Value::Bool(false)),
            "null" => self.literal(Value::Null),
            name => self.variable(name),
        }
    }

    fn quoted(&mut self, quote: char) -> Parsed<String> {
        // Collected in UTF-16, since \u escapes can spell an emoji in two halves.
        let mut units = Vec::new();
        self.advance(1);

        while let Some(character) = self.next_character() {
            if character == quote {
                return Ok(String::from_utf16_lossy(&units));
            }
            if character < ' ' {
                return self.fail("Control characters must be escaped in condition strings.");
            }
            if character != '\\' {
                units.extend(character.encode_utf16(&mut [0; 2]).iter());
                continue;
            }

            units.push(match self.next_character() {
                Some('n') => 0x0a,
                Some('r') => 0x0d,
                Some('t') => 0x09,
                Some('b') => 0x08,
                Some('f') => 0x0c,
                Some(same @ ('"' | '\'' | '\\' | '/')) => same as u16,
                Some('u') => {
                    let digits = self
                        .rest
                        .get(..4)
                        .filter(|digits| digits.bytes().all(|digit| digit.is_ascii_hexdigit()));
                    let Some(unit) = digits.and_then(|digits| u16::from_str_radix(digits, 16).ok())
                    else {
                        return self.fail("Invalid Unicode escape in condition string.");
                    };

                    self.advance(4);

                    unit
                }
                _ => return self.fail("Invalid escape in condition string."),
            });
        }

        self.fail("Unclosed quoted string in condition.")
    }

    /// Reads an operand of a structured condition, where text is always literal and a variable is
    /// written `{"$var": "name"}`.
    fn structured_operand(&mut self, value: &Value) -> Parsed<TypedOperand> {
        if let Value::Object(reference) = value {
            return match reference.get("$var") {
                Some(Value::String(name)) if reference.len() == 1 => self.variable(name),
                _ => self.fail("A variable reference must contain only $var."),
            };
        }
        self.literal(value.clone())
    }

    fn variable(&mut self, name: &str) -> Parsed<TypedOperand> {
        if name.is_empty() || is_longer(name, MAX_LENGTH) {
            return self.fail("Invalid condition variable name.");
        }
        let Some((slot, definition)) = self.compiler.resolve(name) else {
            return self.fail(format!("Unknown response variable \"{name}\"."));
        };
        if definition.kind == VariableType::Collection {
            return self.fail("Conditions cannot use collection variables directly.");
        }

        Ok((Operand::Variable(slot), Some(definition.kind)))
    }

    fn literal(&self, value: Value) -> Parsed<TypedOperand> {
        let kind = match &value {
            Value::Null => None,
            Value::Bool(_) => Some(VariableType::Boolean),
            Value::Number(_) => Some(VariableType::Number),
            Value::String(text) if length(text) > MAX_LENGTH => {
                return self.fail("Condition string literal is too long.");
            }
            Value::String(_) => Some(VariableType::String),
            Value::Array(_) | Value::Object(_) => {
                return self
                    .fail("Condition operands must be primitive values or $var references.");
            }
        };

        Ok((Operand::Literal(value), kind))
    }

    /// Refuses comparing values of different types, instead of converting them while rendering.
    fn comparison(
        &mut self,
        (left, left_type): TypedOperand,
        operator: Operator,
        (right, right_type): TypedOperand,
    ) -> Parsed<Condition> {
        if matches!(operator, Operator::Equal | Operator::NotEqual) {
            if left_type != right_type && left_type.is_some() && right_type.is_some() {
                return self.fail("Equality comparisons require matching operand types.");
            }
        } else {
            let is_text = matches!(
                operator,
                Operator::Contains | Operator::StartsWith | Operator::EndsWith
            );
            let expected = if is_text {
                VariableType::String
            } else {
                VariableType::Number
            };
            if left_type != Some(expected) || right_type != Some(expected) {
                let name = OPERATORS
                    .iter()
                    .find(|(_, other)| *other == operator)
                    .map_or("", |(name, _)| name);
                return self.fail(format!("{name} requires two {} operands.", expected.name()));
            }
        }

        self.count(Condition::Compare {
            left,
            operator,
            right,
        })
    }

    fn count(&mut self, condition: Condition) -> Parsed<Condition> {
        self.operations += 1;
        if self.operations > MAX_OPERATIONS {
            return self.fail(format!(
                "Conditions cannot exceed {MAX_OPERATIONS} operations."
            ));
        }
        Ok(condition)
    }

    fn check_depth(&self, depth: usize) -> Parsed<()> {
        if depth > MAX_CONDITION_DEPTH {
            return self.fail(format!(
                "Conditions cannot exceed {MAX_CONDITION_DEPTH} nested levels."
            ));
        }
        Ok(())
    }

    fn skip_whitespace(&mut self) {
        let skipped = self.rest.len() - self.rest.trim_start_matches(is_whitespace).len();
        self.advance(skipped);
    }

    /// Takes an exact piece of the grammar, after any whitespace.
    fn take(&mut self, token: &str) -> bool {
        self.skip_whitespace();
        let found = self.rest.starts_with(token);
        if found {
            self.advance(token.len());
        }
        found
    }

    fn next_character(&mut self) -> Option<char> {
        let character = self.rest.chars().next()?;
        self.advance(character.len_utf8());
        Some(character)
    }

    fn advance(&mut self, bytes: usize) {
        self.rest = &self.rest[bytes..];
    }

    fn fail<T>(&self, message: impl Into<String>) -> Parsed<T> {
        self.compiler.fail(message)
    }
}

/// How much of the start of the text is a JSON number.
fn number_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    let digits = |start: usize| {
        bytes[start.min(bytes.len())..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count()
    };

    let start = usize::from(bytes.first() == Some(&b'-'));
    let mut end = start
        + if bytes.get(start) == Some(&b'0') {
            1
        } else {
            digits(start)
        };
    if end == start {
        return 0;
    }

    if bytes.get(end) == Some(&b'.') && digits(end + 1) > 0 {
        end += 1 + digits(end + 1);
    }

    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
        let exponent = digits(end + 1 + sign);
        if exponent > 0 {
            end += 1 + sign + exponent;
        }
    }

    end
}

/// How much of the start of the text is a variable name, such as `entry.reason`.
fn name_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut end = 0;

    loop {
        let start = if end == 0 { 0 } else { end + 1 };
        let is_name_start = bytes
            .get(start)
            .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_');
        if !is_name_start || (end > 0 && bytes[end] != b'.') {
            return end;
        }

        let part = bytes[start..]
            .iter()
            .take_while(|byte| byte.is_ascii_alphanumeric() || **byte == b'_');
        end = start + part.count();
    }
}
