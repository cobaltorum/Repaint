//! What plugin apps send: the kinds of signals they have, and the signals.

use std::{collections::HashSet, sync::LazyLock};

use regex_automata::meta::Regex;
use repaint_text::{cut, format_number};
use serde_json::{Map, Value};

use crate::{
    actions::{at, is_unique_by},
    detection::{kind_name, lifetime},
    guild::is_kind_of,
    rules::{
        Issue, Issues, Rule, Settings, anything, choices, id, ids, int, join, json_number,
        json_text, list, number, record, settings, switch, text,
    },
};

const MAX_MANIFEST_BYTES: usize = 16 * 1_024;

/// The most characters of text in one field of a signal.
const MAX_EVIDENCE_TEXT: usize = 100;

/// The most signals and gaps sent at once.
const MAX_BATCH: usize = 50;

/// Characters that don't print, such as line breaks and text direction marks.
static UNPRINTED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\p{C}").expect("the pattern is written here"));

fn plain_text(most: usize) -> Rule {
    text().trim().at_most(most).refine(
        |value| value.as_str().is_some_and(|text| !UNPRINTED.is_match(text)),
        "Use plain printed text.",
    )
}

/// A time with its offset, as ISO 8601 writes it.
fn time() -> Rule {
    text()
        .pattern(
            r"^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$",
        )
        .or("Invalid ISO datetime")
}

choices! {
    pub enum FieldType {
        Text = "text",
        Integer = "integer",
        Number = "number",
        Boolean = "boolean",
    }

    pub enum GapReason {
        Timeout = "timeout",
        Unavailable = "unavailable",
        Unsupported = "unsupported",
        OverBudget = "over_budget",
        MissingPermission = "missing_permission",
        Failed = "failed",
    }
}

settings! {
    /// A field of a kind's signals.
    pub struct Field {
        pub name: String = text().pattern(r"^[a-z][a-z0-9_]{0,31}$"),
        pub r#type: FieldType = FieldType::rule(),
        /// The only texts it can hold.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub values: Option<Vec<String>> = list(plain_text(50).at_least(1))
            .at_least(1)
            .at_most(20)
            .optional(),
        pub optional: bool = switch(false),
    }
    check check_field;
    also strict;

    /// A kind of signal, as its app declares it.
    pub struct Kind {
        pub kind: String = kind_name(),
        pub version: i32 = int().between(1, 10_000),
        pub label: String = plain_text(60).at_least(1),
        pub description: String = plain_text(200).default(""),
        /// What moderators see of a signal, with `{field}` for each field.
        pub display: String = plain_text(200).default(""),
        pub fields: Vec<Field> = list(Field::rule())
            .at_most(10)
            .refine(|fields| is_unique_by(fields, "name"), "Give every field its own name.")
            .or_empty(),
        pub weight: i64 = int().between(0, 1_000).default(0),
        pub expires_after: String = lifetime().default("14d"),
    }
    also strict;

    /// Every kind an app has.
    pub struct Manifest {
        pub kinds: Vec<Kind> = list(Kind::rule()).at_least(1).at_most(30),
    }
    also strict;

    pub struct Signal {
        pub kind: String = text().at_most(100),
        pub version: i32 = int().between(1, 10_000),
        pub member: String = id(),
        pub confidence: f64 = number().between(0, 1).default(1),
        pub evidence: Map<String, Value> = record(text(), anything()).default(Map::new()),
        pub related: Vec<String> = ids().at_most(10).or_empty(),
        pub observed_at: Option<String> = time().optional(),
        pub expires_at: Option<String> = time().optional(),
        pub key: String = text().at_least(1).at_most(200),
        pub gaps: Vec<SignalGap> = list(SignalGap::rule()).at_most(10).or_empty(),
    }
    also strict;

    /// Something a signal's app couldn't check.
    pub struct SignalGap {
        pub input: Option<String> = gap_input(),
        pub reason: GapReason = GapReason::rule(),
    }
    also strict;

    /// The same, without a signal.
    pub struct Gap {
        pub input: Option<String> = gap_input(),
        pub reason: GapReason = GapReason::rule(),
        pub member: String = id(),
        pub observed_at: Option<String> = time().optional(),
    }
    also strict;

    pub struct Batch {
        pub signals: Vec<Signal> = list(Signal::rule()).at_most(MAX_BATCH).or_empty(),
        pub gaps: Vec<Gap> = list(Gap::rule()).at_most(MAX_BATCH).or_empty(),
    }
    check check_batch;
    also strict;
}

fn gap_input() -> Rule {
    text().pattern(r"^[a-z0-9_]{1,20}$").optional()
}

fn check_field(field: &Field, issues: &mut Issues) {
    if field.values.is_some() && field.r#type != FieldType::Text {
        issues.add(at![], "Only text takes a list of values.");
    }
}

fn check_batch(batch: &Batch, issues: &mut Issues) {
    if !(1..=MAX_BATCH).contains(&(batch.signals.len() + batch.gaps.len())) {
        issues.add(
            at![],
            format!("Send between 1 and {MAX_BATCH} signals and gaps."),
        );
    }
}

/// Finds what's in braces in a kind's display.
fn placeholders(display: &str) -> impl Iterator<Item = &str> {
    let starts = display.split('{').skip(1);
    starts.filter_map(|rest| rest.split_once('}').map(|(name, _)| name))
}

fn check_manifest(app_id: &str, manifest: &Manifest, issues: &mut Issues) {
    let mut seen = HashSet::new();
    for (index, kind) in manifest.kinds.iter().enumerate() {
        if !is_kind_of(app_id, &kind.kind) {
            issues.add(
                at!["kinds", index, "kind"],
                format!("Name the kind {app_id}. followed by one word."),
            );
        }

        if !seen.insert(&kind.kind) {
            issues.add(at!["kinds", index, "kind"], "Declare each kind once.");
        }

        let is_declared = |name| kind.fields.iter().any(|field| field.name == name);

        if !placeholders(&kind.display).all(is_declared) {
            issues.add(
                at!["kinds", index, "display"],
                "Every {field} must name a declared field.",
            );
        }
    }

    let size = serde_json::to_value(manifest).map_or(0, |manifest| json_text(&manifest).len());

    if size > MAX_MANIFEST_BYTES {
        issues.add(at!["kinds"], "The manifest is too large.");
    }
}

/// Writes problems for the app's developer, one line each.
fn describe(issues: &[Issue], whole: &str) -> Vec<String> {
    let lines = issues.iter().take(20).map(|issue| {
        let path = if issue.path.is_empty() {
            whole.to_owned()
        } else {
            join(&issue.path)
        };
        cut(&format!("{path}: {}", issue.message), 300)
    });

    lines.collect()
}

impl Batch {
    /// # Errors
    ///
    /// Returns what's wrong with it, for the app's developer.
    pub fn from_app(sent: Value) -> Result<Self, Vec<String>> {
        Self::read(sent).map_err(|issues| describe(&issues, "batch"))
    }
}

impl Manifest {
    /// # Errors
    ///
    /// Returns what's wrong with it, for the app's developer.
    pub fn from_app(app_id: &str, sent: Value) -> Result<Self, Vec<String>> {
        let app_id = app_id.to_owned();
        let rule = Self::rule()
            .check_with(move |manifest: &Self, issues| check_manifest(&app_id, manifest, issues));
        let wrong = |issues: Vec<Issue>| describe(&issues, "manifest");
        Self::read(rule.apply(sent).map_err(wrong)?).map_err(wrong)
    }
}

impl Field {
    /// Whether it can hold anything, so perhaps what a member wrote.
    fn is_unscreened(&self) -> bool {
        self.r#type == FieldType::Text && self.values.is_none()
    }

    fn accepts(&self, value: &Value) -> bool {
        const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

        match self.r#type {
            FieldType::Boolean => value.is_boolean(),
            FieldType::Number => value.is_number(),
            FieldType::Integer => value
                .as_f64()
                .is_some_and(|number| number.fract() == 0.0 && number.abs() <= MAX_SAFE),
            FieldType::Text => value.as_str().is_some_and(|text| match &self.values {
                Some(values) => values.iter().any(|value| value == text),
                None => text.chars().count() <= MAX_EVIDENCE_TEXT,
            }),
        }
    }
}

/// A signal's fields, as they're stored.
#[derive(Debug, PartialEq)]
pub struct Evidence {
    pub evidence: Value,
    /// Text that could be a member's, which only reviewers see.
    pub content: Option<Value>,
}

impl Kind {
    /// Reads a declaration that was saved.
    pub fn saved(declaration: Value) -> Option<Self> {
        Self::read(declaration).ok()
    }

    /// Checks a signal's fields.
    ///
    /// # Errors
    ///
    /// Returns the first field that's wrong or missing.
    pub fn read_evidence(&self, sent: &Map<String, Value>) -> Result<Evidence, &str> {
        let mut screened = Map::new();
        let mut free = Map::new();
        for field in &self.fields {
            let Some(value) = sent.get(&field.name) else {
                if field.optional {
                    continue;
                } else {
                    return Err(&field.name);
                }
            };
            if !field.accepts(value) {
                return Err(&field.name);
            }

            let value = match value.as_f64() {
                Some(number) => json_number(number),
                None => value.clone(),
            };
            let fields = if field.is_unscreened() {
                &mut free
            } else {
                &mut screened
            };
            fields.insert(field.name.clone(), value);
        }

        Ok(Evidence {
            evidence: serde_json::json!({ "fields": screened }),
            content: (!free.is_empty()).then(|| serde_json::json!({ "fields": free })),
        })
    }

    /// Writes what moderators see of a signal.
    ///
    /// # Arguments
    ///
    /// * `evidence`, `content` - As they're stored. Without the content, text that could be a
    ///   member's is hidden.
    pub fn line(&self, evidence: &Value, content: Option<&Value>) -> String {
        if self.display.is_empty() {
            return self.label.clone();
        }

        let mut line = String::new();
        let mut rest = self.display.as_str();
        while let Some((before, after)) = rest.split_once('{') {
            line.push_str(before);

            // Another brace before the end starts over.
            let name = after
                .split_once('}')
                .filter(|(name, _)| !name.contains('{'));
            let Some((name, after)) = name else {
                line.push('{');
                rest = after;
                continue;
            };

            line.push_str(&self.written(name, evidence, content));
            rest = after;
        }

        line + rest
    }

    fn written(&self, name: &str, evidence: &Value, content: Option<&Value>) -> String {
        let Some(field) = self.fields.iter().find(|field| field.name == name) else {
            return "?".to_owned();
        };

        let value = match (field.is_unscreened(), content) {
            (true, None) => return "[hidden]".to_owned(),
            (true, Some(content)) => &content["fields"][name],
            (false, _) => &evidence["fields"][name],
        };
        let text = match value {
            Value::Null => return "?".to_owned(),
            Value::String(text) => text.clone(),
            Value::Number(number) => format_number(number.as_f64().unwrap_or_default()),
            value => value.to_string(),
        };

        let mut plain = String::with_capacity(text.len());
        let mut end = 0;
        for found in UNPRINTED.find_iter(&text) {
            plain.push_str(&text[end..found.start()]);
            plain.push(' ');
            end = found.end();
        }

        plain + &text[end..]
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn manifest(kind: Value) -> Result<Manifest, Vec<String>> {
        Manifest::from_app("game_guard", json!({ "kinds": [kind] }))
    }

    #[test]
    fn reads_manifests() {
        let declared = manifest(json!({
            "kind": "game_guard.cheating", "version": 1, "label": " Cheating ",
            "display": "{score} in {mode}: {note}",
            "fields": [
                { "name": "score", "type": "number" },
                { "name": "mode", "type": "text", "values": ["ranked"] },
                { "name": "note", "type": "text", "optional": true },
            ],
        }));

        let kind = declared.unwrap().kinds.remove(0);
        assert_eq!(kind.label, "Cheating");
        assert_eq!(kind.expires_after, "14d");

        let sent = json!({ "score": 5.0, "mode": "ranked", "note": "a\nb", "other": 1 });
        let evidence = kind.read_evidence(sent.as_object().unwrap()).unwrap();
        assert_eq!(
            evidence.evidence,
            json!({ "fields": { "score": 5, "mode": "ranked" } })
        );

        let content = evidence.content.as_ref();
        assert_eq!(content, Some(&json!({ "fields": { "note": "a\nb" } })));
        assert_eq!(kind.line(&evidence.evidence, None), "5 in ranked: [hidden]");
        assert_eq!(kind.line(&evidence.evidence, content), "5 in ranked: a b");
        let sent = json!({ "score": 5, "mode": "casual" });
        assert_eq!(kind.read_evidence(sent.as_object().unwrap()), Err("mode"));
    }

    #[test]
    fn explains_what_is_wrong() {
        let wrong = manifest(json!({
            "kind": "other.cheating", "version": 1, "label": "A", "display": "{a}", "more": 1,
        }));
        assert_eq!(
            wrong.unwrap_err(),
            [
                r#"kinds.0: Unrecognized key: "more""#,
                "kinds.0.kind: Name the kind game_guard. followed by one word.",
                "kinds.0.display: Every {field} must name a declared field."
            ]
        );

        let batch = |sent| Batch::from_app(sent).unwrap_err();
        assert_eq!(
            batch(json!({})),
            ["batch: Send between 1 and 50 signals and gaps."]
        );
        let gap = json!({ "member": "1", "reason": "timeout", "observed_at": "2026-02-30T00:00Z" });
        assert_eq!(
            batch(json!({ "gaps": [gap] })),
            [
                r"gaps.0.member: Invalid string: must match pattern /^\d{17,20}$/",
                "gaps.0.observed_at: Invalid ISO datetime",
            ]
        );
    }
}
