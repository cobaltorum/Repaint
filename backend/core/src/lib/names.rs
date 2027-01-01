//! Rules for the names members go by, and changing their nicknames.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
    time::Duration,
};

use regex_automata::meta::Regex;
use repaint_config::{
    automod::{MemberScope, NameTrigger, TriggerMatch, WordMatch},
    detection::RiskCheck,
    dictionaries::Disguises,
};
use repaint_text::{
    MatchOptions, PatternError, PatternSet, WordMatcher,
    disguises::{Disguises as Read, read_entry, readings},
};
use serde_json::json;
use twilight_model::guild::Permissions;
use unicode_normalization::UnicodeNormalization;

use crate::{
    app::App,
    lib::{
        automod::{Context, Match, Step, Subject, summary},
        cache::Member,
        handling::{Failure, Place},
        infractions::Person,
        logging::{Category, names},
        settings::GuildSettings,
        utils::{GuildId, cut},
        variables::{member_variables, object},
    },
};

const MAX_NICKNAME_LENGTH: usize = 32;

/// How long a rule leaves a member with the same name alone. Changing their roles or nickname
/// brings their name up again.
const HANDLED: Duration = Duration::from_secs(10 * 60);

/// Symbols that sort a name to the top of the member list.
static HOISTING: LazyLock<Regex> = LazyLock::new(|| {
    #[expect(clippy::expect_used, reason = "the pattern is written here")]
    Regex::new(r"\A[^\p{L}\p{N}]+").expect("the pattern is fine")
});

/// A name rule, ready to be used.
pub struct NameCheck {
    /// Its place in the settings.
    pub index: usize,
    triggers: Vec<(&'static str, Finder)>,
}

/// What a trigger looks for.
struct Finder {
    looks_for: LooksFor,
    is_case_sensitive: bool,
    is_normalized: bool,
    disguises: Read,
}

enum LooksFor {
    Patterns(PatternSet),
    /// The whole name.
    Names(HashSet<String>),
    Words(WordMatcher),
    WholeWords(WordMatcher),
}

/// Prepares text to be compared.
fn prepare(text: &str, is_case_sensitive: bool, is_normalized: bool) -> String {
    let text = match is_normalized {
        true => text.nfkc().collect(),
        false => text.to_owned(),
    };
    match is_case_sensitive {
        true => text,
        false => text.to_lowercase(),
    }
}

impl Finder {
    fn new(trigger: &NameTrigger, entries: Vec<String>) -> Result<Self, PatternError> {
        match trigger {
            NameTrigger::Regex(regex) => {
                let options = MatchOptions {
                    case_insensitive: !regex.case_sensitive,
                    ..MatchOptions::default()
                };
                Ok(Self {
                    looks_for: LooksFor::Patterns(PatternSet::any(&entries, options)?),
                    is_case_sensitive: regex.case_sensitive,
                    is_normalized: regex.normalize,
                    disguises: Read::from(&regex.disguises),
                })
            }
            NameTrigger::Words(words) => {
                let disguises = Read::from(&words.disguises);
                let mut seen = HashSet::new();
                let mut prepared = Vec::new();
                for entry in &entries {
                    let written = prepare(entry, words.case_sensitive, words.normalize);
                    if disguises.confusables || disguises.hidden_characters {
                        let read = read_entry(&written, words.case_sensitive, disguises);
                        prepared.extend([written, read]);
                    } else {
                        prepared.push(written);
                    }
                }
                prepared.retain(|word| seen.insert(word.clone()));
                Ok(Self {
                    looks_for: match words.r#match {
                        WordMatch::Exact => LooksFor::Names(prepared.into_iter().collect()),
                        WordMatch::Contains => LooksFor::Words(WordMatcher::new(&prepared)?),
                        WordMatch::WholeWord => LooksFor::WholeWords(WordMatcher::new(&prepared)?),
                    },
                    is_case_sensitive: words.case_sensitive,
                    is_normalized: words.normalize,
                    disguises,
                })
            }
        }
    }

    /// Finds what a name matches, as written or in disguise.
    fn find(&self, name: &str) -> Option<String> {
        // Expressions handle casing themselves.
        let keeps_case = self.is_case_sensitive || matches!(self.looks_for, LooksFor::Patterns(_));
        let written = prepare(name, keeps_case, self.is_normalized);
        self.look(&written, false).or_else(|| {
            let read = readings(&written, self.is_case_sensitive, self.disguises);
            read.iter()
                .find_map(|reading| self.look(&reading.text, reading.whole_words_only))
        })
    }

    fn look(&self, text: &str, whole_words_only: bool) -> Option<String> {
        let found = match &self.looks_for {
            LooksFor::Patterns(_) if whole_words_only => None,
            LooksFor::Patterns(patterns) => patterns.find(text),
            LooksFor::Names(names) => return names.contains(text).then(|| text.to_owned()),
            LooksFor::Words(words) if !whole_words_only => words.find(text),
            LooksFor::Words(words) | LooksFor::WholeWords(words) => words.find_whole_word(text),
        };
        found.map(|found| found.value)
    }
}

impl NameCheck {
    /// # Arguments
    ///
    /// * `triggers` - Each with the entries of its dictionaries.
    pub fn new(
        index: usize,
        triggers: Vec<(&NameTrigger, Vec<String>)>,
    ) -> Result<Self, PatternError> {
        let triggers = triggers.into_iter().map(|(trigger, entries)| {
            let name = match trigger {
                NameTrigger::Words(_) => "Words",
                NameTrigger::Regex(_) => "Regex",
            };
            Ok((name, Finder::new(trigger, entries)?))
        });
        Ok(Self {
            index,
            triggers: triggers.collect::<Result<_, _>>()?,
        })
    }

    /// Finds everything a name matches, or none when the rule doesn't apply to it.
    fn matches(&self, name: &str, needed: TriggerMatch) -> Option<Vec<Match>> {
        let mut matches = Vec::new();
        for (kind, finder) in &self.triggers {
            match finder.find(name) {
                Some(value) => matches.push(Match {
                    kind: (*kind).to_owned(),
                    value,
                }),
                None if needed == TriggerMatch::All => return None,
                None => {}
            }
        }
        (!matches.is_empty()).then_some(matches)
    }
}

/// Whether a name matches a pattern, as written or in disguise.
pub fn is_blocked(name: &str, patterns: &PatternSet, disguises: &Disguises) -> bool {
    if patterns.is_match(name) {
        return true;
    }
    let read = readings(name, true, Read::from(disguises));
    let mut read = read.iter().filter(|reading| !reading.whole_words_only);
    read.any(|reading| patterns.is_match(&reading.text))
}

/// Whether it's a name Repaint gave.
fn is_neutral(name: &str) -> bool {
    name.strip_prefix("User ").is_some_and(|code| {
        let mut bytes = code.bytes();
        code.len() == 8 && bytes.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
    })
}

fn applies_to(scope: &MemberScope, member: &Member) -> bool {
    let has_any = |roles: &[String]| member.roles.iter().any(|id| names(roles, *id));
    let id = member.id();
    (scope.include_users.is_empty() || names(&scope.include_users, id))
        && !names(&scope.exclude_users, id)
        && (scope.include_roles.is_empty() || has_any(&scope.include_roles))
        && !has_any(&scope.exclude_roles)
}

impl App {
    /// Checks a member's name against the name rules, and takes leading symbols out of it.
    pub async fn check_name(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member: &Arc<Member>,
    ) -> Result<(), Failure> {
        let (own, guild_id) = (&settings.data.automod, settings.id);
        let is_on = own.dehoist_names || own.name_rules.iter().any(|rule| rule.enabled);
        let name = member.display_name();
        if !own.enabled || !is_on || member.user.bot || is_neutral(name) {
            return Ok(());
        }
        let permissions = self.cache.permissions(guild_id, member);
        let is_administrator = permissions.contains(Permissions::ADMINISTRATOR);

        let mut current = Arc::clone(member);
        for check in settings.automod.names(settings) {
            let rule = &own.name_rules[check.index];
            if (is_administrator && !rule.affects_administrators)
                || !applies_to(&rule.scope, member)
            {
                continue;
            }
            let Some(matches) = check.matches(name, rule.r#match) else {
                continue;
            };
            let key = (guild_id, member.id(), rule.id.clone(), name.to_owned());
            if !self.automod.handled_names.claim(key, HANDLED) {
                continue;
            }
            // A risk signal too, where the server wants one. The rule doesn't wait for it.
            let evidence = json!({ "rule": cut(&rule.name, 100) });
            self.member_caught(settings, RiskCheck::NameRule, member.id(), evidence);
            let mut variables = object!({
                "automod_rule_id": rule.id,
                "automod_rule_name": rule.name,
                "automod_native_trigger_type": null,
                "automod_native_alert_message_id": null,
                "automod_native_action": null,
                "automod_matched_keyword": null,
                "automod_matched_content": null,
                "automod_name": name,
                "message_id": null,
                "message_channel_id": null,
                "message_content": "",
                "message_url": null,
                "message_attachment_count": null,
                "message_mention_count": null,
            });
            variables.extend(summary(&matches));
            let context = Context {
                settings,
                rule_id: &rule.id,
                rule_name: &rule.name,
                channel_id: None,
                message_id: None,
                variables,
                operation: "Could not execute a name rule action.",
            };
            let mut subject = Subject::known(Person::Member(current));
            for step in rule.actions.iter().map(Step::from) {
                self.run_steps(&context, &mut subject, [step].into_iter())
                    .await;
                // Whoever was removed can only be banned or messaged from here on.
                if step.removes() {
                    subject.person = Person::User(Arc::clone(&member.user));
                }
            }
            match subject.person {
                Person::Member(left) if !rule.stop_processing => current = left,
                _ => return Ok(()),
            }
        }
        if own.dehoist_names && current.display_name() == name {
            self.dehoist(settings, &current).await;
        }
        Ok(())
    }

    async fn dehoist(&self, settings: &GuildSettings, member: &Arc<Member>) {
        let own = &settings.data.automod;
        let is_exempt = |id: &_| names(&own.dehoist_exempt_roles, *id);
        let name = member.display_name();
        let Some(symbols) = HOISTING.find(name) else {
            return;
        };
        if member.roles.iter().any(is_exempt) {
            return;
        }
        let changed = async {
            let nickname = match &name[symbols.end()..] {
                "" => neutral_nickname()?,
                left => cut(left, MAX_NICKNAME_LENGTH),
            };
            let (why, reason) = (
                "The name started with symbols.",
                "Removed leading symbols from the name",
            );
            self.replace_name(settings, member, &nickname, why, reason)
                .await
        };
        if let Err(failure) = changed.await {
            let place = Place::member(settings.id, member.id());
            let operation = "Could not remove leading symbols from a member name.";
            self.report(&failure, operation, place);
        }
    }

    /// Replaces a member's name, and logs it.
    ///
    /// # Arguments
    ///
    /// * `why` - What the log says about it.
    /// * `reason` - What Discord's audit log says about it.
    ///
    /// # Returns
    ///
    /// The member after the change, or none if Repaint can't change their name.
    pub async fn replace_name(
        &self,
        settings: &GuildSettings,
        member: &Arc<Member>,
        nickname: &str,
        why: &str,
        reason: &str,
    ) -> Result<Option<Arc<Member>>, Failure> {
        let guild_id: GuildId = settings.id;
        if member.nick.as_deref() == Some(nickname) {
            return Ok(Some(Arc::clone(member)));
        }
        if self.nickname_blocker(guild_id, member).await?.is_some() {
            return Ok(None);
        }
        let changes = serde_json::json!({ "nick": nickname });
        let changed = self
            .discord
            .edit_member(guild_id, member.id(), &changes, Some(reason))
            .await?;
        let mut variables = member_variables("target", &self.cache, guild_id, member);
        variables.extend(object!({
            "previous_name": member.display_name(),
            "nickname": nickname,
            "name_filter_reason": why,
        }));
        let key = "logging.name_filtered";
        self.send_log(settings, Category::NameFilter, key, variables, &[])
            .await;
        Ok(changed)
    }
}

// What Repaint does to members' nicknames.

const CHARACTERS: &[u8; 36] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/// Makes a neutral nickname, such as `User A1B2C3D4`.
pub fn neutral_nickname() -> Result<String, Failure> {
    let mut name = "User ".to_owned();
    while name.len() < 13 {
        let mut bytes = [0; 16];
        let filled = getrandom::fill(&mut bytes);
        filled.map_err(|error| Failure::Other(format!("there's no randomness: {error}")))?;
        // Higher numbers would make some characters more likely than others.
        let fair = bytes.into_iter().filter(|byte| *byte < 252);
        let left = 13 - name.len();
        name.extend(
            fair.take(left)
                .map(|byte| char::from(CHARACTERS[usize::from(byte) % CHARACTERS.len()])),
        );
    }
    Ok(name)
}

impl App {
    /// Finds what keeps Repaint from changing a member's nickname, as the end of its message's
    /// name.
    pub async fn nickname_blocker(
        &self,
        guild_id: GuildId,
        target: &Arc<Member>,
    ) -> Result<Option<&'static str>, Failure> {
        let myself = self.myself(guild_id).await?;
        if !self.cache.outranks(guild_id, &myself, target) {
            return Ok(Some("bot_hierarchy"));
        }
        let permissions = self.cache.permissions(guild_id, &myself);
        let is_allowed = permissions.contains(Permissions::MANAGE_NICKNAMES);
        Ok((!is_allowed).then_some("bot_permission"))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn check(trigger: serde_json::Value, entries: &[&str]) -> impl Fn(&str) -> Option<String> {
        let trigger: NameTrigger = serde_json::from_value(trigger).unwrap();
        let entries = entries.iter().map(|entry| (*entry).to_owned()).collect();
        let check = NameCheck::new(0, vec![(&trigger, entries)]).unwrap();
        move |name| Some(check.matches(name, TriggerMatch::Any)?.remove(0).value)
    }

    #[test]
    fn finds_words_and_patterns_in_names() {
        let words = |how: &str, leetspeak: bool| {
            json!({
                "type": "Words", "word_dictionaries": ["a"], "match": how,
                "case_sensitive": false, "normalize": true, "confusables": true,
                "hidden_characters": false, "leetspeak": leetspeak, "spaced_letters": true,
            })
        };
        let contains = check(words("Contains", true), &["Paint"]);
        for name in ["REPAINTED", "ｐａｉｎｔ", "p41nt", "p a i n t", "раіnt"] {
            assert_eq!(contains(name).as_deref(), Some("paint"), "{name}");
        }
        let whole = check(words("WholeWord", false), &["paint"]);
        assert!(whole("repainted").is_none());
        assert!(whole("p41nt").is_none());
        assert!(whole("wet paint").is_some());
        let exact = check(words("Exact", false), &["paint"]);
        assert!(exact("wet paint").is_none());
        assert!(exact("PAINT").is_some());

        let regex = json!({
            "type": "Regex", "pattern_dictionaries": ["a"], "case_sensitive": false,
            "normalize": true, "confusables": false, "hidden_characters": false,
            "leetspeak": false, "spaced_letters": false,
        });
        let regex = check(regex, &["free .*nitro"]);
        assert_eq!(regex("Free NITRO!").as_deref(), Some("Free NITRO"));
    }

    #[test]
    fn finds_symbols_that_hoist() {
        let end = |name: &str| HOISTING.find(name).map(|found| found.end());
        assert_eq!(end("!! ada"), Some(3));
        assert_eq!(end("✨"), Some(3));
        assert_eq!(end("ada!"), None);
        assert!(is_neutral("User A1B2C3D4") && !is_neutral("User ada"));
    }

    #[test]
    fn makes_neutral_nicknames() {
        let name = neutral_nickname().unwrap();
        let code = name.strip_prefix("User ").unwrap();
        assert_eq!(code.len(), 8);
        assert!(code.bytes().all(|byte| CHARACTERS.contains(&byte)));
        assert_ne!(name, neutral_nickname().unwrap());
    }
}
