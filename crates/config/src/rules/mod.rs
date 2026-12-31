//! Checks settings, and fills in what's missing.
//!
//! The dashboard has always shown the wording and order of problems that Zod gives, and saved
//! settings rely on how it fills in defaults, so [`Rule`] does both the way Zod does.

mod check;
mod declare;
mod run;

use std::sync::LazyLock;

use regex_automata::meta::Regex;
pub use repaint_responses::PathPart;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

pub(crate) use check::json_number;
pub(crate) use declare::{choices, settings, variants};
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
    /// A declared type's rule, built once.
    Shared(fn() -> &'static Rule),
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

    pub(crate) fn shared(rule: fn() -> &'static Rule) -> Self {
        Self::of(Kind::Shared(rule))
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
        self.with(Test::Custom(Box::new(move |value, issues| {
            if let Ok(value) = T::deserialize(value) {
                check(&value, issues);
            }
        })))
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
    let values = values.into_iter().map(serde_json::to_value);
    let values = values.collect::<Result<_, _>>();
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
        Rule::shared(Self::shared)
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

fn from_checked<T: DeserializeOwned>(value: Value) -> Result<T, Vec<Issue>> {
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
