//! Describes rules to the frontends: as TypeScript types, and as the paths of their fields.

use std::collections::BTreeMap;

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;

use super::{Kind, Rule};

/// A field inside some settings, for editors that list what there is.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldPath {
    pub path: Vec<&'static str>,
    pub kind: &'static str,
    pub is_list: bool,
    pub is_nullable: bool,
    /// The values one can have, when they're all text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<Value>>,
}

impl Rule {
    /// Every field, except those inside lists and choices between shapes.
    pub fn paths(&self) -> Vec<FieldPath> {
        let mut paths = Vec::new();
        self.add_paths(&mut Vec::new(), false, &mut paths);
        paths
    }

    fn add_paths(
        &self,
        path: &mut Vec<&'static str>,
        is_nullable: bool,
        into: &mut Vec<FieldPath>,
    ) {
        let (kind, values) = match &self.kind {
            Kind::Nullable(rule) => return rule.add_paths(path, true, into),
            Kind::Optional(rule)
            | Kind::Default(rule, _)
            | Kind::Prefault(rule, _)
            | Kind::Before(rule, _)
            | Kind::Then(rule, _) => return rule.add_paths(path, is_nullable, into),
            Kind::Shared(_, rule) => return rule().add_paths(path, is_nullable, into),
            Kind::Text | Kind::Test(..) => ("text", None),
            Kind::Number => ("float", None),
            Kind::Boolean => ("bool", None),
            Kind::OneOf(values) if values.iter().all(Value::is_string) => {
                ("enum", Some(values.clone()))
            }
            _ => ("json", None),
        };

        if !path.is_empty() {
            into.push(FieldPath {
                path: path.clone(),
                kind,
                is_list: false,
                is_nullable,
                values,
            });
        }

        if let Kind::Object { fields, .. } = &self.kind {
            for (name, field) in fields {
                path.push(name);
                field.add_paths(path, false, into);
                path.pop();
            }
        }
    }
}

/// Collects the TypeScript types of checked settings. Settings declared by name keep it, and
/// whatever JSON can hold is called `Json` or `JsonObject`.
#[derive(Default)]
pub struct Types {
    /// By the name's whole Rust path, since two modules can use the same one.
    written: IndexMap<&'static str, String>,
}

impl Types {
    pub fn add(&mut self, rule: &Rule) {
        self.write(rule);
    }

    /// The declarations, in alphabetical order.
    pub fn declarations(self) -> String {
        let declarations: BTreeMap<_, _> = self
            .written
            .iter()
            .map(|(name, written)| (short_name(name), written))
            .collect();
        assert_eq!(
            declarations.len(),
            self.written.len(),
            "two types share a name"
        );
        declarations
            .iter()
            .map(|(name, written)| format!("export type {name} = {written};\n\n"))
            .collect()
    }

    fn write(&mut self, rule: &Rule) -> String {
        match &rule.kind {
            Kind::Text | Kind::Test(..) => "string".to_owned(),
            Kind::Number => "number".to_owned(),
            Kind::Boolean => "boolean".to_owned(),
            Kind::Anything => "Json".to_owned(),
            Kind::OneOf(values) => union(values.iter().map(Value::to_string)),
            Kind::List(item) => {
                let item = self.write(item);
                if item.contains(" | ") {
                    format!("({item})[]")
                } else {
                    format!("{item}[]")
                }
            }
            Kind::Object { fields, .. } => {
                let fields = fields.iter().map(|(name, field)| {
                    let mark = if matches!(field.kind, Kind::Optional(_)) {
                        "?"
                    } else {
                        ""
                    };
                    let written = self.write(field).replace('\n', "\n\t");
                    format!("\n\t{name}{mark}: {written};")
                });

                format!("{{{}\n}}", fields.collect::<String>())
            }
            Kind::Variants(variants) => {
                union(variants.iter().map(|(_, variant)| self.write(variant)))
            }
            // A rule that changes what passed is another way to write what the others accept.
            Kind::Any(rules) => union(
                rules
                    .iter()
                    .filter(|rule| !matches!(rule.kind, Kind::Then(..)))
                    .map(|rule| self.write(rule)),
            ),
            Kind::Record(_, value) if matches!(value.kind, Kind::Anything) => {
                "JsonObject".to_owned()
            }
            Kind::Record(_, value) => format!("Record<string, {}>", self.write(value)),
            Kind::Nullable(rule) => format!("{} | null", self.write(rule)),
            Kind::Optional(rule)
            | Kind::Default(rule, _)
            | Kind::Prefault(rule, _)
            | Kind::Before(rule, _)
            | Kind::Then(rule, _) => self.write(rule),
            Kind::Shared(name, rule) => {
                if !self.written.contains_key(name) {
                    // Steps hold steps, so the name has to be taken before its type is written.
                    self.written.insert(name, String::new());
                    let written = self.write(rule());
                    self.written.insert(name, written);
                }
                short_name(name)
            }
        }
    }
}

fn union(types: impl Iterator<Item = String>) -> String {
    types.collect::<Vec<_>>().join(" | ")
}

/// `repaint_config::automod::Mute` as `AutomodMute`, and `…::automod::AutomodRule` as it is.
fn short_name(name: &str) -> String {
    let mut parts = name.rsplit("::");
    let own = parts.next().unwrap_or_default();
    let module = parts
        .next()
        .unwrap_or_default()
        .split('_')
        .map(|word| {
            let (first, rest) = word.split_at(word.len().min(1));
            first.to_uppercase() + rest
        })
        .collect::<String>();

    let module = match module.strip_suffix("ies") {
        Some(start) => format!("{start}y"),
        None => module.trim_end_matches('s').to_owned(),
    };

    if own.starts_with(&module) {
        own.to_owned()
    } else {
        format!("{module}{own}")
    }
}
