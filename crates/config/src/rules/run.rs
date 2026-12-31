use serde_json::{Map, Value};

use super::check::{length_of, whole_as_integer};
use super::{Issue, Issues, Kind, PathPart, Rule, Stops};

/// A value on its way through a rule. A missing value is `None`.
pub(super) struct Payload {
    pub(super) value: Option<Value>,
    pub(super) issues: Vec<Issue>,
    /// Whether changing the value was given up on.
    aborted: bool,
}

/// What a rule does with a missing value.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Missing {
    Refuses,
    Allows,
    FillsIn,
}

impl Payload {
    pub(super) fn new(value: Option<Value>) -> Self {
        Self {
            value,
            issues: Vec::new(),
            aborted: false,
        }
    }

    pub(super) fn add(&mut self, message: impl Into<String>, stops: Stops) {
        self.issues.push(Issue {
            path: Vec::new(),
            message: message.into(),
            stops,
        });
    }

    fn wrong_type(&mut self, expected: &str) {
        let received = match &self.value {
            None => "undefined",
            Some(Value::Null) => "null",
            Some(Value::Bool(_)) => "boolean",
            Some(Value::Number(_)) => "number",
            Some(Value::String(_)) => "string",
            Some(Value::Array(_)) => "array",
            Some(Value::Object(_)) => "object",
        };
        self.add(
            format!("Invalid input: expected {expected}, received {received}"),
            Stops::MostChecks,
        );
    }

    /// Takes over another value's problems, found at `part`.
    fn adopt(&mut self, part: impl Into<PathPart>, issues: Vec<Issue>) {
        let part = part.into();
        self.issues.extend(issues.into_iter().map(|mut issue| {
            issue.path.insert(0, part.clone());
            issue
        }));
    }

    fn skips_most_checks(&self) -> bool {
        self.aborted
            || self
                .issues
                .iter()
                .any(|issue| issue.stops != Stops::Nothing)
    }

    fn skips_every_check(&self) -> bool {
        self.aborted
            || self
                .issues
                .iter()
                .any(|issue| issue.stops == Stops::EveryCheck)
    }
}

impl Rule {
    pub(super) fn run(&self, payload: &mut Payload) {
        if let Some(problem) = self.too_long(payload.value.as_ref()) {
            return payload.add(problem, Stops::EveryCheck);
        }
        self.kind.run(payload);

        for check in &self.checks {
            let runs = if check.is_of_length() {
                !payload.skips_every_check() && payload.value.as_ref().and_then(length_of).is_some()
            } else {
                !payload.skips_most_checks()
            };
            if runs {
                check.run(payload);
            }
        }
    }

    /// What's wrong with a list that's too long to look through. Checks of its length say so only
    /// when nothing is checked before them.
    fn too_long(&self, value: Option<&Value>) -> Option<String> {
        let value = value.filter(|value| value.is_array() && matches!(self.kind, Kind::List(_)))?;
        self.checks
            .iter()
            .take_while(|check| check.is_of_length())
            .find_map(|check| check.length_problem(value).filter(|_| check.is_most()))
    }

    fn when_missing(&self) -> Missing {
        match &self.kind {
            Kind::Default(..) | Kind::Prefault(..) => Missing::FillsIn,
            Kind::Optional(inner) => match inner.when_missing() {
                Missing::FillsIn => Missing::FillsIn,
                _ => Missing::Allows,
            },
            Kind::Nullable(inner) | Kind::Then(inner, _) => inner.when_missing(),
            _ => Missing::Refuses,
        }
    }

    fn can_stay_missing(&self) -> bool {
        match &self.kind {
            Kind::Optional(_) => true,
            Kind::Nullable(inner) => inner.can_stay_missing(),
            _ => false,
        }
    }
}

impl Kind {
    fn run(&self, payload: &mut Payload) {
        match self {
            Self::Text if !matches!(payload.value, Some(Value::String(_))) => {
                payload.wrong_type("string");
            }
            Self::Boolean if !matches!(payload.value, Some(Value::Bool(_))) => {
                payload.wrong_type("boolean");
            }
            Self::Text | Self::Boolean | Self::Anything => {}
            Self::Number => match &mut payload.value {
                Some(Value::Number(number)) => whole_as_integer(number),
                _ => payload.wrong_type("number"),
            },
            Self::OneOf(values) => one_of(values, payload),
            Self::List(item) => list(item, payload),
            Self::Object { fields, strict } => object(fields, *strict, payload),
            Self::Variants(variants) => variant(variants, payload),
            Self::Any(rules) => any_of(rules, payload),
            Self::Record(key, value) => record(key, value, payload),
            Self::Optional(inner) => {
                if payload.value.is_some() {
                    inner.run(payload);
                } else if inner.when_missing() == Missing::FillsIn {
                    let mut filled = Payload::new(None);
                    inner.run(&mut filled);
                    payload.value = filled.value.filter(|_| filled.issues.is_empty());
                }
            }
            Self::Nullable(inner) => {
                if payload.value != Some(Value::Null) {
                    inner.run(payload);
                }
            }
            Self::Default(inner, value) => {
                if payload.value.is_none() {
                    payload.value = Some(value.clone());
                } else {
                    inner.run(payload);
                }
            }
            Self::Prefault(inner, value) => {
                payload.value.get_or_insert_with(|| value.clone());
                inner.run(payload);
            }
            Self::Before(inner, change) => {
                payload.value = payload.value.take().map(change);
                inner.run(payload);
            }
            Self::Then(inner, change) => {
                inner.run(payload);
                if !payload.issues.is_empty() {
                    payload.aborted = true;
                } else if let Some(value) = payload.value.take() {
                    let mut issues = Issues::default();
                    payload.value = change(value, &mut issues);
                    payload
                        .issues
                        .extend(issues.0.into_iter().map(|issue| Issue {
                            stops: Stops::MostChecks,
                            ..issue
                        }));
                }
            }
            Self::Shared(rule) => rule().run(payload),
            Self::Test(test, message) => {
                if !test(payload.value.as_ref()) {
                    payload.add(*message, Stops::EveryCheck);
                }
            }
        }
    }
}

fn one_of(values: &[Value], payload: &mut Payload) {
    let is_known = payload
        .value
        .as_ref()
        .is_some_and(|value| match (value, values) {
            (Value::Number(number), _) => values
                .iter()
                .any(|value| value.is_number() && value.as_f64() == number.as_f64()),
            _ => values.contains(value),
        });
    if is_known {
        if let Some(Value::Number(number)) = &mut payload.value {
            whole_as_integer(number);
        }
        return;
    }

    let names: Vec<String> = values.iter().map(Value::to_string).collect();
    let message = match &names[..] {
        [name] => format!("Invalid input: expected {name}"),
        _ => format!("Invalid option: expected one of {}", names.join("|")),
    };
    payload.add(message, Stops::MostChecks);
}

fn list(item: &Rule, payload: &mut Payload) {
    let Some(Value::Array(items)) = &mut payload.value else {
        return payload.wrong_type("array");
    };

    let mut found = Vec::new();
    for (index, value) in items.iter_mut().enumerate() {
        let mut inner = Payload::new(Some(value.take()));
        item.run(&mut inner);
        *value = inner.value.unwrap_or_default();
        if !inner.issues.is_empty() {
            found.push((index, inner.issues));
        }
    }
    for (index, issues) in found {
        payload.adopt(index, issues);
    }
}

fn object(fields: &[(&'static str, Rule)], strict: bool, payload: &mut Payload) {
    if !matches!(payload.value, Some(Value::Object(_))) {
        return payload.wrong_type("object");
    }
    let Some(Value::Object(mut input)) = payload.value.take() else {
        return;
    };

    let mut output = Map::with_capacity(fields.len());
    for (key, rule) in fields {
        let value = input.get_mut(*key).map(Value::take);
        let is_missing = value.is_none();
        let mut inner = Payload::new(value);
        rule.run(&mut inner);

        if is_missing && rule.can_stay_missing() {
            if rule.when_missing() == Missing::Allows || !inner.issues.is_empty() {
                continue;
            }
        } else if is_missing && rule.when_missing() == Missing::Refuses && inner.issues.is_empty() {
            inner.add(
                "Invalid input: expected nonoptional, received undefined",
                Stops::MostChecks,
            );
        }
        payload.adopt(*key, inner.issues);
        if let Some(value) = inner.value {
            output.insert((*key).to_owned(), value);
        }
    }

    if strict {
        let unknown: Vec<String> = input
            .keys()
            .filter(|key| !fields.iter().any(|(name, _)| name == key))
            .map(|key| format!("\"{key}\""))
            .collect();
        if !unknown.is_empty() {
            let plural = if unknown.len() > 1 { "s" } else { "" };
            payload.add(
                format!("Unrecognized key{plural}: {}", unknown.join(", ")),
                Stops::Nothing,
            );
        }
    }
    payload.value = Some(Value::Object(output));
}

fn variant(variants: &[(&'static str, Rule)], payload: &mut Payload) {
    let Some(Value::Object(fields)) = &payload.value else {
        return payload.wrong_type("object");
    };
    let kind = fields.get("type").and_then(Value::as_str);
    if let Some((_, rule)) = variants.iter().find(|(name, _)| Some(*name) == kind) {
        return rule.run(payload);
    }

    let names: Vec<String> = variants
        .iter()
        .map(|(name, _)| format!("'{name}'"))
        .collect();
    payload.add(
        format!(
            "Invalid discriminator value. Expected {}",
            names.join(" | ")
        ),
        Stops::MostChecks,
    );
    if let Some(issue) = payload.issues.last_mut() {
        issue.path.push("type".into());
    }
}

fn any_of(rules: &[Rule], payload: &mut Payload) {
    let mut nearly = Vec::new();
    for rule in rules {
        let mut result = Payload::new(payload.value.clone());
        rule.run(&mut result);
        if result.issues.is_empty() {
            *payload = result;
            return;
        }
        if !result.skips_most_checks() {
            nearly.push(result);
        }
    }

    // Only one kind of value was meant, so its own problems say more.
    match nearly.pop() {
        Some(result) if nearly.is_empty() => *payload = result,
        _ => payload.add("Invalid input", Stops::MostChecks),
    }
}

fn record(key_rule: &Rule, value_rule: &Rule, payload: &mut Payload) {
    if !matches!(payload.value, Some(Value::Object(_))) {
        return payload.wrong_type("record");
    }
    let Some(Value::Object(input)) = payload.value.take() else {
        return;
    };

    let mut output = Map::with_capacity(input.len());
    for (key, value) in input {
        // It isn't an ordinary key in JavaScript.
        if key == "__proto__" {
            continue;
        }
        let mut name = Payload::new(Some(Value::String(key.clone())));
        key_rule.run(&mut name);
        let (true, Some(Value::String(name))) = (name.issues.is_empty(), name.value) else {
            payload.issues.push(Issue {
                path: vec![key.as_str().into()],
                message: "Invalid key in record".to_owned(),
                stops: Stops::MostChecks,
            });
            continue;
        };

        let mut inner = Payload::new(Some(value));
        value_rule.run(&mut inner);
        payload.adopt(key.as_str(), inner.issues);
        output.insert(name, inner.value.unwrap_or_default());
    }
    payload.value = Some(Value::Object(output));
}
