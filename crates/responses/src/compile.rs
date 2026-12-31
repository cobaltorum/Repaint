use std::sync::Arc;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use crate::actions::find_action;
use crate::condition::{Condition, Parser, Slot, inline_end};
use crate::variables::{VariableDefinition, VariableGroup, VariableType, Variables};
use crate::{Object, PathPart, at};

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
