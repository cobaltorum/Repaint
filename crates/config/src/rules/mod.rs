//! Checks settings, and fills in what's missing.
//!
//! The dashboard has always shown the wording and order of problems that Zod gives, and saved
//! settings rely on how it fills in defaults, so [`Rule`] does both the way Zod does.

pub mod outline;
mod run;

use std::{fmt::Write, sync::LazyLock};

use regex_automata::meta::Regex;
use repaint_text::{format_number, trim};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

pub(crate) use declare::{choices, settings, variants};
pub use repaint_responses::PathPart;
use run::Payload;

/// One thing wrong with some settings, written for whoever is editing them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Issue {
    pub path: Vec<PathPart>,
    pub message: String,
    #[serde(skip)]
    stops: Stops,
}

/// Which checks a problem keeps from running on the value it was found in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stops {
    Nothing,
    /// Every check except those of a length.
    MostChecks,
    EveryCheck,
}

/// The problems a check found, with paths that start at the checked value.
#[derive(Default)]
pub struct Issues(Vec<Issue>);

impl Issue {
    pub(crate) fn new(path: Vec<PathPart>, message: String) -> Self {
        Self {
            path,
            message,
            stops: Stops::Nothing,
        }
    }
}

impl Issues {
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }

    pub(crate) fn into_vec(self) -> Vec<Issue> {
        self.0
    }

    pub fn add(&mut self, path: impl Into<Vec<PathPart>>, message: impl Into<String>) {
        self.0.push(Issue::new(path.into(), message.into()));
    }
}

/// What a value has to be, and what to fill in where it's missing.
pub struct Rule {
    kind: Kind,
    checks: Vec<Check>,
}

pub(crate) type Fields = Vec<(&'static str, Rule)>;

enum Kind {
    Text,
    Number,
    Boolean,
    /// One of these exact values.
    OneOf(Vec<Value>),
    List(Box<Rule>),
    Object {
        fields: Fields,
        strict: bool,
    },
    /// An object whose rule depends on its `type`.
    Variants(Vec<(&'static str, Rule)>),
    /// Whatever the first matching rule accepts.
    Any(Vec<Rule>),
    /// An object with any keys that follow the first rule.
    Record(Box<Rule>, Box<Rule>),
    Optional(Box<Rule>),
    Nullable(Box<Rule>),
    /// Fills in a value, which isn't checked.
    Default(Box<Rule>, Value),
    /// Fills in a value, then checks it, so its own fields are filled in too.
    Prefault(Box<Rule>, Value),
    /// Changes a value before it's checked.
    Before(Box<Rule>, fn(Value) -> Value),
    /// Changes a value that passed.
    Then(Box<Rule>, fn(Value, &mut Issues) -> Option<Value>),
    /// A declared type's name and rule, built once.
    Shared(&'static str, fn() -> &'static Rule),
    /// Anything that passes a test.
    Anything,
    Test(fn(Option<&Value>) -> bool, &'static str),
}

struct Check {
    test: Test,
    /// What to say instead of the usual wording.
    message: Option<String>,
}

type CustomCheck = Box<dyn Fn(&Value, &mut Issues) + Send + Sync>;

enum Test {
    Trim,
    Lowercase,
    AtLeastLong(usize),
    AtMostLong(usize),
    Pattern(&'static str, Regex),
    Url,
    Whole,
    Least(f64),
    MoreThan(f64),
    Most(f64),
    Refine(fn(&Value) -> bool, Vec<PathPart>),
    Custom(CustomCheck),
}

impl Rule {
    fn of(kind: Kind) -> Self {
        Self {
            kind,
            checks: Vec::new(),
        }
    }

    pub(crate) fn shared(name: &'static str, rule: fn() -> &'static Rule) -> Self {
        Self::of(Kind::Shared(name, rule))
    }

    fn with(mut self, test: Test) -> Self {
        self.checks.push(Check {
            test,
            message: None,
        });
        self
    }

    /// Words the last check's problem.
    pub(crate) fn or(mut self, message: impl Into<String>) -> Self {
        if let Some(check) = self.checks.last_mut() {
            check.message = Some(message.into());
        }
        self
    }

    pub(crate) fn trim(self) -> Self {
        self.with(Test::Trim)
    }

    pub(crate) fn lowercase(self) -> Self {
        self.with(Test::Lowercase)
    }

    /// The fewest characters or items.
    pub(crate) fn at_least(self, length: usize) -> Self {
        self.with(Test::AtLeastLong(length))
    }

    /// The most characters or items.
    pub(crate) fn at_most(self, length: usize) -> Self {
        self.with(Test::AtMostLong(length))
    }

    /// Matches a regular expression, which problems quote as JavaScript writes it.
    pub(crate) fn pattern(self, source: &'static str) -> Self {
        // \d means only ASCII digits in JavaScript.
        let regex = Regex::new(&source.replace(r"\d", "[0-9]"));
        self.with(Test::Pattern(
            source,
            regex.expect("the pattern is written in this crate"),
        ))
    }

    pub(crate) fn least(self, value: f64) -> Self {
        self.with(Test::Least(value))
    }

    pub(crate) fn most(self, value: f64) -> Self {
        self.with(Test::Most(value))
    }

    pub(crate) fn between(self, least: i64, most: i64) -> Self {
        self.least(least as f64).most(most as f64)
    }

    pub(crate) fn positive(self) -> Self {
        self.with(Test::MoreThan(0.0))
    }

    pub(crate) fn refine(self, test: fn(&Value) -> bool, message: impl Into<String>) -> Self {
        self.refine_at(test, Vec::new(), message)
    }

    pub(crate) fn refine_at(
        self,
        test: fn(&Value) -> bool,
        path: impl Into<Vec<PathPart>>,
        message: impl Into<String>,
    ) -> Self {
        self.with(Test::Refine(test, path.into())).or(message)
    }

    /// Runs a check on the finished value. It's skipped when a field is so wrong that the value
    /// can't be read, which is a problem of its own.
    pub(crate) fn check<T: DeserializeOwned + 'static>(self, check: fn(&T, &mut Issues)) -> Self {
        self.check_with(check)
    }

    /// The same, with a check made for this one value.
    pub(crate) fn check_with<T: DeserializeOwned + 'static>(
        self,
        check: impl Fn(&T, &mut Issues) + Send + Sync + 'static,
    ) -> Self {
        self.with(Test::Custom(Box::new(move |value, issues| {
            if let Ok(value) = T::deserialize(value) {
                check(&value, issues);
            }
        })))
    }

    /// Refuses fields an object doesn't have.
    pub(crate) fn strict(mut self) -> Self {
        if let Kind::Object { strict, .. } = &mut self.kind {
            *strict = true;
        }
        self
    }

    pub(crate) fn optional(self) -> Self {
        Self::of(Kind::Optional(Box::new(self)))
    }

    pub(crate) fn nullable(self) -> Self {
        Self::of(Kind::Nullable(Box::new(self)))
    }

    /// Can be null, and is when it's missing.
    pub(crate) fn or_null(self) -> Self {
        self.nullable().default(Value::Null)
    }

    pub(crate) fn default(self, value: impl Serialize) -> Self {
        let value = serde_json::to_value(value).expect("the default is written in this crate");
        Self::of(Kind::Default(Box::new(self), value))
    }

    /// A list that starts out empty.
    pub(crate) fn or_empty(self) -> Self {
        self.default(Value::Array(Vec::new()))
    }

    /// Fills in an object from its fields' own defaults.
    pub(crate) fn filled(self) -> Self {
        self.filled_from(Value::Object(Map::new()))
    }

    pub(crate) fn filled_from(self, value: Value) -> Self {
        Self::of(Kind::Prefault(Box::new(self), value))
    }

    pub(crate) fn then(self, change: fn(Value, &mut Issues) -> Option<Value>) -> Self {
        Self::of(Kind::Then(Box::new(self), change))
    }

    pub(crate) fn before(self, change: fn(Value) -> Value) -> Self {
        Self::of(Kind::Before(Box::new(self), change))
    }

    /// Checks a value and fills in what's missing.
    pub fn apply(&self, value: Value) -> Result<Value, Vec<Issue>> {
        let mut payload = Payload::new(Some(value));
        self.run(&mut payload);
        match payload.value {
            Some(value) if payload.issues.is_empty() => Ok(value),
            _ => Err(payload.issues),
        }
    }
}

pub(crate) fn text() -> Rule {
    Rule::of(Kind::Text)
}

pub(crate) fn url() -> Rule {
    text().with(Test::Url)
}

/// A whole number that JavaScript can hold exactly.
pub(crate) fn int() -> Rule {
    number().with(Test::Whole)
}

pub(crate) fn number() -> Rule {
    Rule::of(Kind::Number)
}

pub(crate) fn boolean() -> Rule {
    Rule::of(Kind::Boolean)
}

/// A switch that starts off or on.
pub(crate) fn switch(on: bool) -> Rule {
    boolean().default(on)
}

pub(crate) fn one_of(values: impl IntoIterator<Item = impl Serialize>) -> Rule {
    let values = values
        .into_iter()
        .map(serde_json::to_value)
        .collect::<Result<_, _>>();
    Rule::of(Kind::OneOf(
        values.expect("the values are written in this crate"),
    ))
}

pub(crate) fn list(item: Rule) -> Rule {
    Rule::of(Kind::List(Box::new(item)))
}

pub(crate) fn object(fields: Fields) -> Rule {
    Rule::of(Kind::Object {
        fields,
        strict: false,
    })
}

/// An object that refuses any other fields.
pub(crate) fn strict_object(fields: Fields) -> Rule {
    Rule::of(Kind::Object {
        fields,
        strict: true,
    })
}

pub(crate) fn variants(variants: Vec<(&'static str, Rule)>) -> Rule {
    Rule::of(Kind::Variants(variants))
}

/// The rule for settings that also say which kind they are, and fields every kind has.
pub(crate) fn variant<T: Settings>(kind: &'static str, shared: Fields) -> Rule {
    let mut fields = vec![("type", one_of([kind]))];
    fields.extend(shared);
    fields.extend(T::fields());
    T::checks(object(fields))
}

pub(crate) fn any_of(rules: Vec<Rule>) -> Rule {
    Rule::of(Kind::Any(rules))
}

pub(crate) fn record(key: Rule, value: Rule) -> Rule {
    Rule::of(Kind::Record(Box::new(key), Box::new(value)))
}

/// Whatever JSON can hold.
pub(crate) fn anything() -> Rule {
    Rule::of(Kind::Anything)
}

pub(crate) fn test(test: fn(Option<&Value>) -> bool, message: &'static str) -> Rule {
    Rule::of(Kind::Test(test, message))
}

/// Joins a path with dots, such as `steps.0.then.1`.
pub(crate) fn join(path: &[PathPart]) -> String {
    let parts = path.iter().map(|part| match part {
        PathPart::Index(index) => index.to_string(),
        PathPart::Key(key) => key.clone(),
    });
    parts.collect::<Vec<_>>().join(".")
}

/// A Discord ID.
pub(crate) fn id() -> Rule {
    text().pattern(r"^\d{17,20}$")
}

/// Different Discord IDs.
pub(crate) fn ids() -> Rule {
    list(id())
}

/// Settings of one kind, with the rule they follow.
pub trait Settings: Serialize + DeserializeOwned + 'static {
    /// Its whole Rust path.
    #[doc(hidden)]
    const NAME: &'static str;

    /// The fields' rules, in the order the dashboard lists them.
    #[doc(hidden)]
    fn fields() -> Vec<(&'static str, Rule)>;

    /// Adds the checks that need more than one field.
    #[doc(hidden)]
    fn checks(rule: Rule) -> Rule {
        rule
    }

    /// The rule for the whole of it.
    fn shared() -> &'static Rule;

    fn rule() -> Rule {
        Rule::shared(Self::NAME, Self::shared)
    }

    /// Checks settings from outside and fills in what's missing.
    fn read(value: Value) -> Result<Self, Vec<Issue>> {
        from_checked(Self::shared().apply(value)?)
    }
}

/// Settings where everything is as it starts out.
pub fn initial<T: Settings>() -> T {
    match T::read(Value::Object(Map::new())) {
        Ok(settings) => settings,
        Err(issues) => panic!("the defaults should pass: {issues:?}"),
    }
}

pub(crate) fn from_checked<T: DeserializeOwned>(value: Value) -> Result<T, Vec<Issue>> {
    serde_json::from_value(value).map_err(|error| {
        vec![Issue {
            path: Vec::new(),
            message: format!("These settings can't be read: {error}"),
            stops: Stops::EveryCheck,
        }]
    })
}

/// Where a rule that's built once is kept.
pub(crate) type Kept = LazyLock<Rule>;

/// The largest number JavaScript counts with exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

impl Check {
    fn is_of_length(&self) -> bool {
        matches!(self.test, Test::AtLeastLong(_) | Test::AtMostLong(_))
    }

    fn run(&self, payload: &mut Payload) {
        let Some(value) = &mut payload.value else {
            return;
        };

        let problem = match &self.test {
            Test::Custom(check) => {
                let mut issues = Issues::default();
                check(value, &mut issues);
                payload.issues.append(&mut issues.0);
                return;
            }
            Test::Refine(test, path) => {
                if !test(value) {
                    payload.issues.push(Issue {
                        path: path.clone(),
                        message: self.message.clone().unwrap_or_default(),
                        stops: Stops::Nothing,
                    });
                }
                return;
            }
            Test::AtLeastLong(_) | Test::AtMostLong(_) => self.length_problem(value),
            test => match value {
                Value::String(text) => check_text(test, text),
                Value::Number(number) => check_number(test, number.as_f64().unwrap_or_default()),
                _ => None,
            },
        };
        let Some(problem) = problem else {
            return;
        };

        let is_fraction = matches!(self.test, Test::Whole)
            && matches!(value, Value::Number(number) if !is_whole(number));
        let stops = if is_fraction {
            Stops::EveryCheck
        } else {
            Stops::Nothing
        };
        payload.add(self.message.clone().unwrap_or(problem), stops);
    }

    fn is_most(&self) -> bool {
        matches!(self.test, Test::AtMostLong(_))
    }

    /// What's wrong with a value's length, as Zod words it.
    fn length_problem(&self, value: &Value) -> Option<String> {
        let (of, length) = length_of(value)?;
        let problem = match self.test {
            Test::AtLeastLong(least) if length < least => {
                format!("Too small: expected {of} to have >={least} {}", unit(of))
            }
            Test::AtMostLong(most) if length > most => {
                format!("Too big: expected {of} to have <={most} {}", unit(of))
            }
            _ => return None,
        };

        Some(self.message.clone().unwrap_or(problem))
    }
}

fn check_text(test: &Test, text: &mut String) -> Option<String> {
    match test {
        Test::Trim => {
            let trimmed = trim(text);
            if trimmed.len() < text.len() {
                *text = trimmed.to_owned();
            }
            None
        }
        Test::Lowercase => {
            *text = text.to_lowercase();
            None
        }
        Test::Pattern(source, regex) => (!regex.is_match(text.as_str()))
            .then(|| format!("Invalid string: must match pattern /{source}/")),
        Test::Url => {
            let trimmed = trim(text);
            if url::Url::parse(trimmed).is_err() {
                return Some("Invalid URL".to_owned());
            }
            *text = trimmed.replace(['\t', '\n', '\r'], "");
            None
        }
        _ => None,
    }
}

fn check_number(test: &Test, number: f64) -> Option<String> {
    let (is_wrong, problem) = match test {
        Test::Whole if number.fract() != 0.0 => {
            return Some("Invalid input: expected int, received number".to_owned());
        }
        Test::Whole if number > 0.0 => (
            number > MAX_SAFE_INTEGER,
            "Too big: expected int to be <=9007199254740991".to_owned(),
        ),
        Test::Whole => (
            number < -MAX_SAFE_INTEGER,
            "Too small: expected int to be >=-9007199254740991".to_owned(),
        ),
        Test::Least(least) => (
            number < *least,
            format!(
                "Too small: expected number to be >={}",
                format_number(*least)
            ),
        ),
        Test::MoreThan(least) => (
            number <= *least,
            format!(
                "Too small: expected number to be >{}",
                format_number(*least)
            ),
        ),
        Test::Most(most) => (
            number > *most,
            format!("Too big: expected number to be <={}", format_number(*most)),
        ),
        _ => return None,
    };

    is_wrong.then_some(problem)
}

/// What a value is made of and how many it has. Characters are counted, not UTF-16 units.
fn length_of(value: &Value) -> Option<(&'static str, usize)> {
    match value {
        Value::String(text) => Some(("string", text.chars().count())),
        Value::Array(items) => Some(("array", items.len())),
        _ => None,
    }
}

fn unit(of: &str) -> &'static str {
    if of == "string" {
        "characters"
    } else {
        "items"
    }
}

fn is_whole(number: &Number) -> bool {
    number.as_f64().is_some_and(|number| number.fract() == 0.0)
}

/// Writes 5.0 as 5, since JavaScript has one kind of number.
fn whole_as_integer(number: &mut Number) {
    if let Some(value) = number.as_f64()
        && number.is_f64()
        && value.fract() == 0.0
        && value.abs() <= MAX_SAFE_INTEGER
    {
        *number = Number::from(value as i64);
    }
}

/// Writes a number as JavaScript does, where infinite ones turn into null.
pub fn json_number(number: f64) -> Value {
    Number::from_f64(number).map_or(Value::Null, |mut number| {
        whole_as_integer(&mut number);
        number.into()
    })
}

// Tells whether settings changed since they were loaded.

/// Hashes settings so that the order of their keys doesn't matter. The database stores them as
/// jsonb, which reorders keys.
pub fn revision(settings: &Value) -> String {
    let mut hash = String::with_capacity(64);
    for byte in Sha256::digest(stable_json(settings)) {
        let _ = write!(hash, "{byte:02x}");
    }
    hash
}

/// Writes JSON as JavaScript does.
pub(crate) fn json_text(value: &Value) -> String {
    let mut json = String::new();
    write_value(value, false, &mut json);
    json
}

/// The same, with sorted keys.
pub(crate) fn stable_json(value: &Value) -> String {
    let mut json = String::new();
    write_value(value, true, &mut json);
    json
}

fn write_value(value: &Value, sorts: bool, json: &mut String) {
    match value {
        Value::Number(number) => {
            json.push_str(&format_number(number.as_f64().unwrap_or_default()));
        }
        Value::Array(items) => {
            json.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    json.push(',');
                }
                write_value(item, sorts, json);
            }
            json.push(']');
        }
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            if sorts {
                keys.sort_by_cached_key(|key| {
                    (
                        array_index(key).unwrap_or(u32::MAX),
                        key.encode_utf16().collect::<Vec<_>>(),
                    )
                });
            }

            json.push('{');

            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    json.push(',');
                }
                let _ = write!(json, "{}:", Value::from(key.as_str()));
                write_value(&fields[key], sorts, json);
            }

            json.push('}');
        }
        _ => {
            let _ = write!(json, "{value}");
        }
    }
}

/// JavaScript objects list keys that are array indexes first, from lowest to highest.
fn array_index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index < u32::MAX && index.to_string() == key).then_some(index)
}

mod declare {

    /// Declares settings: each field's type, and after `=` the rule it follows.
    ///
    /// `..name: Type` takes in the fields of other settings. `check function` runs a check on the
    /// whole of it, and `also strict` refuses any other fields.
    macro_rules! settings {
    ($(
        $(#[$meta:meta])*
        pub struct $name:ident {
            $($body:tt)*
        }
        $(check $check:path;)*
        $(also $change:ident;)?
    )*) => {$(
        settings!(@fields [$(#[$meta])* $name] [$($check)*; $($change)?] [] [] $($body)*);
    )*};

    (@fields $head:tt $checks:tt [$($out:tt)*] [$($rules:tt)*]
        $(#[$meta:meta])* pub $field:ident: $type:ty = $rule:expr, $($rest:tt)*
    ) => {
        settings!(@fields $head $checks
            [$($out)* $(#[$meta])* pub $field: $type,]
            [$($rules)* vec![(stringify!($field).trim_start_matches("r#"), $rule)],]
            $($rest)*);
    };
    (@fields $head:tt $checks:tt [$($out:tt)*] [$($rules:tt)*]
        $(#[$meta:meta])* pub ..$field:ident: $type:ty, $($rest:tt)*
    ) => {
        settings!(@fields $head $checks
            [$($out)* $(#[$meta])* #[serde(flatten)] pub $field: $type,]
            [$($rules)* <$type as $crate::rules::Settings>::fields(),]
            $($rest)*);
    };
    (@fields [$(#[$meta:meta])* $name:ident] [$($check:path)*; $($change:ident)?] [$($out:tt)*] [$($rules:tt)*]) => {
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq, ::serde::Serialize, ::serde::Deserialize)]
        pub struct $name { $($out)* }

        impl $crate::rules::Settings for $name {
            const NAME: &'static str = concat!(module_path!(), "::", stringify!($name));

            fn fields() -> Vec<(&'static str, $crate::rules::Rule)> {
                let groups: Vec<Vec<(&'static str, $crate::rules::Rule)>> = vec![$($rules)*];
                groups.into_iter().flatten().collect()
            }

            fn checks(rule: $crate::rules::Rule) -> $crate::rules::Rule {
                rule$(.$change())?$(.check::<$name>($check))*
            }

            fn shared() -> &'static $crate::rules::Rule {
                static RULE: $crate::rules::Kept = $crate::rules::Kept::new(|| {
                    $name::checks($crate::rules::object($name::fields()))
                });
                &RULE
            }
        }
    };
}

    /// Declares settings of several kinds, told apart by their `type`.
    macro_rules! variants {
    ($(
        $(#[$meta:meta])*
        pub enum $name:ident {
            $($(#[$variant_meta:meta])* $variant:ident($type:ty),)*
        }
    )*) => {$(
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq, ::serde::Serialize, ::serde::Deserialize)]
        #[serde(tag = "type")]
        pub enum $name {
            $($(#[$variant_meta])* $variant($type),)*
        }

        impl $name {
            pub fn kind(&self) -> &'static str {
                match self {
                    $(Self::$variant(_) => stringify!($variant),)*
                }
            }

            #[allow(dead_code)]
            pub(crate) fn rule() -> $crate::rules::Rule {
                static RULE: $crate::rules::Kept =
                    $crate::rules::Kept::new(|| $name::rule_with(Vec::new));
                $crate::rules::Rule::shared(
                    concat!(module_path!(), "::", stringify!($name)),
                    || &RULE,
                )
            }

            /// The rule for something that has these settings and `shared` ones.
            #[allow(dead_code)]
            pub(crate) fn rule_with(
                shared: fn() -> $crate::rules::Fields,
            ) -> $crate::rules::Rule {
                $crate::rules::variants(vec![$((
                    stringify!($variant),
                    $crate::rules::variant::<$type>(stringify!($variant), shared()),
                ),)*])
            }
        }
    )*};
}

    /// Declares a setting with a fixed list of choices, and how each is saved if not by its name.
    macro_rules! choices {
    ($(
        $(#[$meta:meta])*
        pub enum $name:ident {
            $($(#[$choice_meta:meta])* $choice:ident $(= $saved:literal)?,)*
        }
    )*) => {$(
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, ::serde::Serialize, ::serde::Deserialize)]
        pub enum $name {
            $($(#[$choice_meta])* $(#[serde(rename = $saved)])? $choice,)*
        }

        #[allow(dead_code)]
        impl $name {
            pub const ALL: &[Self] = &[$(Self::$choice,)*];

            pub(crate) fn rule() -> $crate::rules::Rule {
                $crate::rules::one_of(Self::ALL)
            }
        }
    )*};
}

    pub(crate) use {choices, settings, variants};
}
