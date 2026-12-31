//! Tables of keys and values that commands look up, such as answers to common questions.

use std::collections::HashSet;

use super::steps::{Action, Steps};
use super::{CustomCommand, step_id};
use crate::actions::at;
use crate::rules::{Issues, PathPart, list, settings, text};
use crate::tiers::Limit;

settings! {
    pub struct Table {
        /// What steps look it up by.
        pub name: String = step_id(),
        pub description: String = text().trim().at_most(100).default(""),
        pub entries: Vec<TableEntry> = list(TableEntry::rule())
            .at_most(Limit::CustomCommandTableEntries.ceiling() as usize)
            .or_empty(),
    }
    check check_keys;

    pub struct TableEntry {
        pub key: String = text().trim().at_least(1).or("Enter a key.").at_most(100),
        pub value: String = text().at_least(1).or("Enter a value.").at_most(4_000),
    }
}

impl Table {
    /// Finds an entry. Capital letters in its key don't matter.
    pub fn find(&self, key: &str) -> Option<&TableEntry> {
        let key = key.to_lowercase();
        self.entries
            .iter()
            .find(|entry| entry.key.to_lowercase() == key)
    }
}

fn check_keys(table: &Table, issues: &mut Issues) {
    let mut keys = HashSet::new();
    for (index, entry) in table.entries.iter().enumerate() {
        if !keys.insert(entry.key.to_lowercase()) {
            issues.add(
                at!["entries", index, "key"],
                format!("\"{}\" is already a key.", entry.key),
            );
        }
    }
}

/// Checks that tables have different names and that commands only use tables that exist.
pub(crate) fn check_tables(commands: &[CustomCommand], tables: &[Table], issues: &mut Issues) {
    let mut names = HashSet::new();
    for (index, table) in tables.iter().enumerate() {
        if !names.insert(table.name.as_str()) {
            issues.add(
                at!["tables", index, "name"],
                format!("Another table is already named \"{}\".", table.name),
            );
        }
    }

    let missing = |table: &str| format!("There is no table named \"{table}\".");
    for (index, command) in commands.iter().enumerate() {
        check_steps(
            &command.steps,
            &at!["custom", index, "steps"],
            &mut |table, path| {
                if !names.contains(table) {
                    issues.add(path, missing(table));
                }
            },
        );
        for (position, argument) in command.arguments.iter().enumerate() {
            if let Some(table) = &argument.autocomplete
                && !names.contains(table.as_str())
            {
                issues.add(
                    at!["custom", index, "arguments", position, "autocomplete"],
                    missing(table),
                );
            }
        }
    }
}

/// Reports every table that steps look something up in.
fn check_steps(steps: &Steps, path: &[PathPart], report: &mut dyn FnMut(&str, Vec<PathPart>)) {
    for (index, step) in steps.iter().enumerate() {
        let path = [path, &at![index]].concat();
        if let Action::Lookup(lookup) = &step.action {
            report(&lookup.table, [&path[..], &at!["table"]].concat());
        }
        for (branch, steps) in step.branches() {
            check_steps(steps, &[&path[..], &branch].concat(), report);
        }
    }
}
