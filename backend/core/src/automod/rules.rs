//! One server's rules, ready to check messages and names with.

use std::{
    cmp::Reverse,
    sync::{Arc, Mutex, OnceLock, PoisonError},
};

use repaint_automod::{AutomodError, CompiledRules, Threads};
use repaint_config::{
    automod::{NameRule, NameTrigger, TriggerMatch},
    dictionaries::{Dictionary, Holds},
    read_dictionaries,
    tiers::Limit,
};
use repaint_pattern::PatternSet;
use repaint_service::error;
use serde_json::{Value, json};

use super::names::NameCheck;
use crate::settings::GuildSettings;

/// A server's rules, each prepared when it's first needed.
#[derive(Default)]
pub struct ServerRules {
    messages: Mutex<Option<Arc<MessageRules>>>,
    names: OnceLock<Vec<NameCheck>>,
    /// What join protection doesn't let in.
    pub(crate) blocked_names: OnceLock<Option<PatternSet>>,
}

/// The rules that check messages.
pub struct MessageRules {
    /// None when no rule is on, so there's nothing to check.
    pub engine: Option<CompiledRules>,
    /// The rules the engine has, in its order.
    pub rules: Vec<EngineRule>,
}

pub struct EngineRule {
    /// Its place in the settings.
    pub index: usize,
    /// What its triggers are called.
    pub triggers: Vec<String>,
}

impl ServerRules {
    /// Gets the message rules. The same ones check every message, since they count messages.
    pub fn messages(
        &self,
        settings: &GuildSettings,
        threads: &Threads,
    ) -> Result<Arc<MessageRules>, AutomodError> {
        let mut known = self.messages.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(rules) = &*known {
            return Ok(Arc::clone(rules));
        }
        let rules = Arc::new(compile(settings, threads)?);
        *known = Some(Arc::clone(&rules));
        Ok(rules)
    }

    /// Forgets the message rules after the engine lost them.
    pub fn forget_messages(&self) {
        let mut known = self.messages.lock().unwrap_or_else(PoisonError::into_inner);
        *known = None;
    }

    /// Gets the name rules that are on, those with the highest priority first.
    pub fn names(&self, settings: &GuildSettings) -> &[NameCheck] {
        self.names.get_or_init(|| {
            let rules = &settings.data.automod.name_rules;
            let priorities = rules.iter().map(|rule| rule.priority);
            let kept = active(priorities, settings.limit(Limit::AutomodNameRules));
            let mut checks: Vec<_> = kept
                .into_iter()
                .filter(|index| rules[*index].enabled)
                .filter_map(|index| {
                    let triggers = fill_names(&rules[index], &settings.data.dictionaries)?;
                    let check = NameCheck::new(index, triggers);
                    check
                        .inspect_err(|error| {
                            let id = settings.id;
                            error!("A name rule of server {id} can't be used: {error}.");
                        })
                        .ok()
                })
                .collect();
            checks.sort_by_key(|check| Reverse(rules[check.index].priority));
            checks
        })
    }
}

/// Gets the places of the rules that a server's plan reaches: those with the highest priority.
/// The rest stay saved, but do nothing.
fn active(priorities: impl Iterator<Item = i64>, limit: i64) -> Vec<usize> {
    let mut places: Vec<_> = priorities.enumerate().collect();
    places.sort_by_key(|(_, priority)| Reverse(*priority));
    places.truncate(usize::try_from(limit).unwrap_or_default());
    let mut places: Vec<_> = places.into_iter().map(|(index, _)| index).collect();
    places.sort_unstable();
    places
}

/// Whether a rule can still match after losing the triggers that have nothing to look for.
fn can_match(needed: TriggerMatch, kept: usize, all: usize) -> bool {
    match needed {
        TriggerMatch::All => kept == all,
        TriggerMatch::Any => kept > 0,
    }
}

/// Gets a name rule's triggers with what they look for, or none if it can never match.
fn fill_names<'a>(
    rule: &'a NameRule,
    dictionaries: &[Dictionary],
) -> Option<Vec<(&'a NameTrigger, Vec<String>)>> {
    let triggers: Vec<_> = rule
        .triggers
        .iter()
        .filter_map(|trigger| {
            let (ids, holds) = match trigger {
                NameTrigger::Words(words) => (&words.word_dictionaries, Holds::Words),
                NameTrigger::Regex(regex) => (&regex.pattern_dictionaries, Holds::Patterns),
            };
            let entries = read_dictionaries(dictionaries, ids, holds).entries;
            let entries: Vec<_> = entries.into_iter().map(str::to_owned).collect();
            (!entries.is_empty()).then_some((trigger, entries))
        })
        .collect();
    can_match(rule.r#match, triggers.len(), rule.triggers.len()).then_some(triggers)
}

/// Puts what a message trigger looks for into it, or gets false if there's nothing.
fn fill(trigger: &mut Value, dictionaries: &[Dictionary]) -> bool {
    let (field, name, holds) = match trigger["type"].as_str() {
        Some("Words") => ("word_dictionaries", "words", Holds::Words),
        Some("Regex") => ("pattern_dictionaries", "patterns", Holds::Patterns),
        Some("Links") => ("domain_dictionaries", "domains", Holds::Domains),
        _ => return true,
    };
    let ids: Vec<_> = trigger[field].as_array().into_iter().flatten().collect();
    let ids: Vec<_> = ids
        .into_iter()
        .filter_map(|id| id.as_str().map(str::to_owned))
        .collect();
    let contents = read_dictionaries(dictionaries, &ids, holds);
    // A list of what's allowed that lost a part would match what it should let through.
    let is_too_strict = !contents.missing.is_empty() && trigger["mode"] == "Allow";
    let is_useful = !contents.entries.is_empty() && !is_too_strict;
    trigger[name] = contents.entries.into_iter().collect();
    is_useful
}

fn compile(settings: &GuildSettings, threads: &Threads) -> Result<MessageRules, AutomodError> {
    let own = &settings.data.automod;
    let nothing = || MessageRules {
        engine: None,
        rules: Vec::new(),
    };
    if !own.enabled {
        return Ok(nothing());
    }
    let priorities = own.rules.iter().map(|rule| rule.priority);
    let mut rules = Vec::new();
    let mut filled = Vec::new();
    for index in active(priorities, settings.limit(Limit::AutomodRules)) {
        let rule = &own.rules[index];
        let written = serde_json::to_value(rule);
        let mut written = written.map_err(|error| AutomodError::Invalid(error.to_string()))?;
        let Some(triggers) = written["triggers"].as_array_mut() else {
            continue;
        };
        triggers.retain_mut(|trigger| fill(trigger, &settings.data.dictionaries));
        if !rule.enabled || !can_match(rule.r#match, triggers.len(), rule.triggers.len()) {
            continue;
        }
        let names = triggers
            .iter()
            .filter_map(|trigger| trigger["type"].as_str());
        rules.push(EngineRule {
            index,
            triggers: names.map(str::to_owned).collect(),
        });
        filled.push(written);
    }
    if rules.is_empty() {
        return Ok(nothing());
    }
    let config = json!({ "enabled": true, "rules": filled }).to_string();
    Ok(MessageRules {
        engine: Some(threads.compile(config)?),
        rules,
    })
}
