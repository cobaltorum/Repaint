//! A server's own lists of words, patterns and domains, which other settings choose from, and the
//! disguises words are found behind.

use std::collections::HashSet;

use indexmap::IndexSet;
use repaint_text::{MatchOptions, Pattern, automod::validate_pattern, length};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::{
    Guild,
    actions::{at, is_unique, is_unique_by},
    automod::{NameTrigger, RegexTrigger, Trigger, WordTrigger},
    rules::{Issue, Issues, PathPart, Rule, list, settings, switch, text, variants},
};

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

// The disguises a text check can read through.

settings! {
    /// Each only adds ways to match: text is always matched as written too, and a server's own
    /// words are never read as leetspeak or joined together.
    pub struct Disguises {
        /// Reads letters from other alphabets, and styled or full-width ones, as the letters they
        /// imitate. Text written wholly in another alphabet is left as it is.
        pub confusables: bool = switch(false),

        /// Reads past invisible characters, and marks stacked over letters.
        pub hidden_characters: bool = switch(false),

        /// Reads digits and symbols as the letters they stand in for, in words that have a
        /// letter. They're read as lowercase letters, which matters only where casing does.
        pub leetspeak: bool = switch(false),

        /// Reads single letters in a row as one word, and letters split by punctuation. Only
        /// whole words match letters split by punctuation, so expressions don't see those.
        pub spaced_letters: bool = switch(false),
    }
}

impl From<&Disguises> for repaint_text::disguises::Disguises {
    fn from(disguises: &Disguises) -> Self {
        Self {
            confusables: disguises.confusables,
            hidden_characters: disguises.hidden_characters,
            leetspeak: disguises.leetspeak,
            spaced_letters: disguises.spaced_letters,
        }
    }
}

// Where a server uses its dictionaries, and checks that need them and the settings together.
// They run when settings are saved, so saved ones always load.

/// The most words all of automod's rules can match together, and their characters.
const MAX_WORDS: usize = 5_000;
const MAX_WORD_CHARACTERS: usize = 64_000;

/// The same for patterns.
const MAX_PATTERNS: usize = 40;
const MAX_PATTERN_CHARACTERS: usize = 15_600;

/// The most memory all of automod's patterns can need, in bytes.
const MAX_PATTERN_MEMORY: usize = 512 * 1_024;

/// The most patterns join protection can match.
const MAX_JOIN_PATTERNS: usize = 10;

/// What the dictionaries a setting uses hold.
#[derive(Debug, Default)]
pub struct Contents<'d> {
    /// Each entry once.
    pub entries: IndexSet<&'d str>,
    /// The IDs that lead to no dictionary of the right kind.
    pub missing: Vec<&'d str>,
}

/// One setting that uses dictionaries.
#[derive(Debug)]
pub struct DictionaryUse<'g> {
    pub path: Vec<PathPart>,
    /// What uses them in words, such as `AutoMod rule "Links"`.
    pub user: String,
    pub holds: Holds,
    pub ids: &'g [String],
}

/// Reads the dictionaries a setting uses.
pub fn read_dictionaries<'d>(
    dictionaries: &'d [Dictionary],
    ids: &'d [String],
    holds: Holds,
) -> Contents<'d> {
    let mut contents = Contents::default();
    for id in ids {
        let found = dictionaries
            .iter()
            .find(|dictionary| dictionary.about().id == *id && dictionary.holds() == holds);
        match found {
            Some(found) => contents
                .entries
                .extend(found.entries().iter().map(String::as_str)),
            None => contents.missing.push(id),
        }
    }

    contents
}

/// A trigger that matches what's in dictionaries.
struct ListTrigger<'g> {
    path: Vec<PathPart>,
    /// The rule it's in, such as `Name rule "Slurs"`.
    rule: String,
    holds: Holds,
    ids: &'g [String],
    case_sensitive: bool,
}

/// What a trigger's entries are, the field that lists its dictionaries, and whether case matters.
type Listed<'g> = (Holds, &'static str, &'g [String], bool);

fn words(trigger: &WordTrigger) -> Listed<'_> {
    let ids = &trigger.word_dictionaries;
    (
        Holds::Words,
        "word_dictionaries",
        ids,
        trigger.case_sensitive,
    )
}

fn patterns(trigger: &RegexTrigger) -> Listed<'_> {
    let ids = &trigger.pattern_dictionaries;
    let field = "pattern_dictionaries";
    (Holds::Patterns, field, ids, trigger.case_sensitive)
}

fn listed(trigger: &Trigger) -> Option<Listed<'_>> {
    match trigger {
        Trigger::Words(trigger) => Some(words(trigger)),
        Trigger::Regex(trigger) => Some(patterns(trigger)),
        Trigger::Links(trigger) => {
            let ids = &trigger.domain_dictionaries;
            Some((Holds::Domains, "domain_dictionaries", ids, false))
        }
        _ => None,
    }
}

fn listed_in_names(trigger: &NameTrigger) -> Listed<'_> {
    match trigger {
        NameTrigger::Words(trigger) => words(trigger),
        NameTrigger::Regex(trigger) => patterns(trigger),
    }
}

impl Guild {
    /// Every setting that uses dictionaries.
    pub fn dictionary_uses(&self) -> Vec<DictionaryUse<'_>> {
        let triggers = self.list_triggers().into_iter();
        let mut uses: Vec<_> = triggers
            .map(|trigger| DictionaryUse {
                path: trigger.path,
                user: trigger.rule,
                holds: trigger.holds,
                ids: trigger.ids,
            })
            .collect();

        let bypass = &self.detection.content_analysis.filter_bypass;
        let in_bypass = |field| at!["detection", "content_analysis", "filter_bypass", field].into();
        uses.extend([
            DictionaryUse {
                path: join_patterns_path(),
                user: "Join protection".to_owned(),
                holds: Holds::Patterns,
                ids: &self.join_protection.blocked_username_pattern_dictionaries,
            },
            DictionaryUse {
                path: in_bypass("word_dictionaries"),
                user: "Filter bypass".to_owned(),
                holds: Holds::Words,
                ids: &bypass.word_dictionaries,
            },
            DictionaryUse {
                path: in_bypass("pattern_dictionaries"),
                user: "Filter bypass".to_owned(),
                holds: Holds::Patterns,
                ids: &bypass.pattern_dictionaries,
            },
        ]);

        uses
    }

    /// Finds what's wrong with the dictionaries, or with how settings use them.
    pub fn dictionary_problems(&self) -> Vec<Issue> {
        let mut issues = Issues::default();
        check_contents(&self.dictionaries, &mut issues);
        self.check_references(&mut issues);
        self.check_automod_lists(&mut issues);
        self.check_join_patterns(&mut issues);
        issues.into_vec()
    }

    fn list_triggers(&self) -> Vec<ListTrigger<'_>> {
        let mut triggers = Vec::new();
        for (rule_index, rule) in self.automod.rules.iter().enumerate() {
            for (index, trigger) in rule.triggers.iter().enumerate() {
                if let Some(listed) = listed(trigger) {
                    let label = format!("AutoMod rule \"{}\"", rule.name);
                    triggers.push(list_trigger("rules", label, rule_index, index, listed));
                }
            }
        }

        for (rule_index, rule) in self.automod.name_rules.iter().enumerate() {
            for (index, trigger) in rule.triggers.iter().enumerate() {
                let listed = listed_in_names(trigger);
                let label = format!("Name rule \"{}\"", rule.name);
                triggers.push(list_trigger("name_rules", label, rule_index, index, listed));
            }
        }

        triggers
    }

    fn check_references(&self, issues: &mut Issues) {
        for used in self.dictionary_uses() {
            let missing = read_dictionaries(&self.dictionaries, used.ids, used.holds).missing;
            for id in missing {
                let mut dictionaries = self.dictionaries.iter();
                let user = &used.user;
                let message = match dictionaries.find(|found| found.about().id == id) {
                    Some(other) => format!(
                        "{user} needs {}, but \"{}\" holds {}.",
                        used.holds.name(),
                        other.about().name,
                        other.holds().name()
                    ),
                    None => format!(
                        "{user} uses a dictionary that doesn't exist. Choose another, or add it back."
                    ),
                };

                issues.add(&used.path[..], message);
            }
        }
    }

    fn check_automod_lists(&self, issues: &mut Issues) {
        let mut checked = HashSet::new();
        let mut words = 0;
        let mut word_characters = 0;
        let mut patterns = 0;
        let mut pattern_characters = 0;
        let mut memory = 0;

        for trigger in self.list_triggers() {
            let contents = read_dictionaries(&self.dictionaries, trigger.ids, trigger.holds);
            let entries = &contents.entries;
            let characters: usize = entries.iter().map(|entry| length(entry)).sum();
            let mut report = |message: &str| {
                issues.add(&trigger.path[..], format!("{}: {message}", trigger.rule));
            };

            // It would never match, which quietly turns the rule off. A missing dictionary is a
            // problem of its own.
            if entries.is_empty() && contents.missing.is_empty() {
                report("a trigger's dictionaries are empty. Add entries, or choose another.");
            }

            let most = match trigger.holds {
                Holds::Patterns => 10,
                Holds::Words | Holds::Domains => 1_000,
            };
            if entries.len() > most {
                let holds = trigger.holds.name();
                report(&format!("a trigger can match at most {most} {holds}."));
            }

            match trigger.holds {
                Holds::Words => {
                    words += entries.len();
                    word_characters += characters;
                }
                Holds::Patterns => {
                    patterns += entries.len();
                    pattern_characters += characters;
                    for pattern in entries {
                        if !checked.insert((trigger.case_sensitive, *pattern)) {
                            continue;
                        }
                        match validate_pattern(pattern, !trigger.case_sensitive) {
                            Ok(needed) => memory += needed,
                            Err(problem) => report(&problem),
                        }
                    }
                }
                Holds::Domains => {}
            }
        }

        let path = at!["automod", "rules"];
        if words > MAX_WORDS || word_characters > MAX_WORD_CHARACTERS {
            issues.add(
                &path[..],
                format!(
                    "AutoMod's rules can match at most {MAX_WORDS} words, {MAX_WORD_CHARACTERS} characters in all."
                ),
            );
        }

        if patterns > MAX_PATTERNS || pattern_characters > MAX_PATTERN_CHARACTERS {
            issues.add(
                &path[..],
                format!(
                    "AutoMod's rules can match at most {MAX_PATTERNS} patterns, {MAX_PATTERN_CHARACTERS} characters in all."
                ),
            );
        }

        if memory > MAX_PATTERN_MEMORY {
            issues.add(
                path,
                "AutoMod's patterns need too much memory together. Simplify or remove some.",
            );
        }
    }

    fn check_join_patterns(&self, issues: &mut Issues) {
        let ids = &self.join_protection.blocked_username_pattern_dictionaries;
        let patterns = read_dictionaries(&self.dictionaries, ids, Holds::Patterns).entries;
        let options = MatchOptions {
            case_insensitive: true,
            ..MatchOptions::default()
        };

        if patterns.len() > MAX_JOIN_PATTERNS {
            issues.add(
                join_patterns_path(),
                format!("Join protection can match at most {MAX_JOIN_PATTERNS} patterns."),
            );
        } else if patterns
            .iter()
            .any(|pattern| Pattern::new(pattern, options).is_err())
        {
            issues.add(
                join_patterns_path(),
                "Join protection uses a pattern that isn't a valid regular expression.",
            );
        }
    }
}

fn list_trigger<'g>(
    list: &str,
    rule: String,
    rule_index: usize,
    index: usize,
    (holds, field, ids, case_sensitive): Listed<'g>,
) -> ListTrigger<'g> {
    ListTrigger {
        path: at!["automod", list, rule_index, "triggers", index, field].into(),
        rule,
        holds,
        ids,
        case_sensitive,
    }
}

fn join_patterns_path() -> Vec<PathPart> {
    at!["join_protection", "blocked_username_pattern_dictionaries"].into()
}

fn check_contents(dictionaries: &[Dictionary], issues: &mut Issues) {
    let mut names = HashSet::new();
    for (index, dictionary) in dictionaries.iter().enumerate() {
        let name = &dictionary.about().name;
        if !names.insert(name.nfkc().collect::<String>().to_lowercase()) {
            issues.add(
                at!["dictionaries", index, "name"],
                format!("Two dictionaries are named \"{name}\". Give each its own name."),
            );
        }

        if dictionary.holds() != Holds::Patterns {
            continue;
        }

        for (entry, pattern) in dictionary.entries().iter().enumerate() {
            if Pattern::new(pattern, MatchOptions::default()).is_err() {
                issues.add(
                    at!["dictionaries", index, "entries", entry],
                    format!(
                        "Dictionary \"{name}\" holds a pattern that isn't a valid regular expression."
                    ),
                );
            }
        }
    }
}
