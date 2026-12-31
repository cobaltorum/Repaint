//! A server's own lists of words, patterns and domains, which other settings choose from.

use serde_json::Value;

use crate::actions::{is_unique, is_unique_by};
use crate::rules::{Rule, list, settings, text, variants};

/// Far above what a server needs, and above what moving older lists into dictionaries can make,
/// since settings that don't load leave a server on the defaults.
pub const MAX_DICTIONARIES: usize = 500;

/// Above the longest list any setting held before there were dictionaries.
pub const MAX_ENTRIES: usize = 5_000;

/// The most dictionaries one setting can use.
pub const MAX_REFERENCES: usize = 25;

settings! {
    pub struct WordList {
        pub ..about: About,
        /// Words or phrases.
        pub entries: Vec<String> = entries(text().trim().at_least(1).at_most(256)),
    }

    pub struct PatternList {
        pub ..about: About,
        /// Regular expressions. A space can be part of one, so none is trimmed.
        pub entries: Vec<String> = entries(text().at_least(1).at_most(260)),
    }

    pub struct DomainList {
        pub ..about: About,
        pub entries: Vec<String> = entries(text().trim().lowercase().at_least(1).at_most(253)),
    }

    pub struct About {
        /// What settings that use it refer to.
        pub id: String = dictionary_id(),
        /// The name admins see.
        pub name: String = text().trim().at_least(1).at_most(80),
    }
}

variants! {
    /// It only holds entries. What's done with them is up to whatever uses it.
    pub enum Dictionary {
        Words(WordList),
        Patterns(PatternList),
        Domains(DomainList),
    }
}

fn entries(entry: Rule) -> Rule {
    list(entry).at_most(MAX_ENTRIES).or_empty()
}

fn dictionary_id() -> Rule {
    text()
        .trim()
        .pattern(r"^[a-z0-9][a-z0-9_-]{0,63}$")
        .or("Use up to 64 lowercase letters, digits, _ or -.")
}

/// The dictionaries a setting uses.
pub(crate) fn dictionary_ids() -> Rule {
    list(dictionary_id())
        .at_most(MAX_REFERENCES)
        .refine(is_unique, "Choose each dictionary once.")
}

/// Only checks each dictionary's own shape. What needs the rest of the settings is checked when
/// they're saved, so saved ones always load.
pub(crate) fn dictionaries() -> Rule {
    list(Dictionary::rule())
        .at_most(MAX_DICTIONARIES)
        .refine(
            |dictionaries: &Value| is_unique_by(dictionaries, "id"),
            "Give every dictionary its own ID.",
        )
        .or_empty()
}

/// What a dictionary holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Holds {
    Words,
    Patterns,
    Domains,
}

impl Holds {
    /// What an admin would call the entries.
    pub fn name(self) -> &'static str {
        match self {
            Self::Words => "words",
            Self::Patterns => "patterns",
            Self::Domains => "domains",
        }
    }
}

impl Dictionary {
    pub fn holds(&self) -> Holds {
        match self {
            Self::Words(_) => Holds::Words,
            Self::Patterns(_) => Holds::Patterns,
            Self::Domains(_) => Holds::Domains,
        }
    }

    pub fn about(&self) -> &About {
        match self {
            Self::Words(list) => &list.about,
            Self::Patterns(list) => &list.about,
            Self::Domains(list) => &list.about,
        }
    }

    pub fn entries(&self) -> &[String] {
        match self {
            Self::Words(list) => &list.entries,
            Self::Patterns(list) => &list.entries,
            Self::Domains(list) => &list.entries,
        }
    }
}
