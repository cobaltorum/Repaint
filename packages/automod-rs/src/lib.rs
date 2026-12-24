//! Compiles a guild's automod rules once and inspects messages against them.

#![warn(missing_docs)]

mod config;
mod context;
mod matcher;
mod native;
mod state;

use ahash::{AHashMap, AHashSet};
use config::{
    AutomodConfig, ContentKind, LinkMode, MatchMode, RuleConfig, ScopeConfig, TriggerConfig,
    WordMatchMode,
};
pub use context::AutomodMessageInput;
use context::{MessageContext, ViewKey};
use matcher::{RegexGroup, RegexGroupKey, WordGroup, WordGroupKey};
use napi_derive::napi;
use repaint_regex::{
    automod::{WorkBudget, WorkLimit},
    disguises::{Disguises, read_entry},
};
use state::{Cooldowns, SlidingWindow};
use unicode_normalization::UnicodeNormalization;

/// Maximum matcher operations spent on one message across all rules.
pub const MAXIMUM_INSPECTION_WORK: usize = 250_000;

/// Maximum matcher operations spent on all of one message's readings through disguises, for
/// word triggers and again for regex triggers. Each reading is also held to the limit above.
pub const MAXIMUM_MESSAGE_READING_WORK: usize = 4_000_000;

/// Maximum bytes of readings made through disguises for one message, over every mix of options
/// its rules ask for.
pub const MAXIMUM_MESSAGE_READING_BYTES: usize = 2_000_000;

/// Result returned while compiling an automod engine.
pub type EngineResult<T> = Result<T, String>;

/// One configured rule matched by native inspection.
#[napi(object)]
pub struct AutomodNativeMatch {
    /// Rule position in the original validated guild configuration.
    pub rule_index: u32,

    /// Trigger positions that satisfied the rule's match mode.
    pub trigger_indexes: Vec<u32>,

    /// Human-readable values produced by the corresponding triggers.
    pub trigger_values: Vec<String>,
}

/// Confirmed rule matches and rules whose matching encountered the shared work limit.
#[napi(object)]
#[derive(Default)]
pub struct AutomodInspection {
    /// Rules whose conditions were conclusively satisfied.
    pub matches: Vec<AutomodNativeMatch>,
    /// Original indexes of rules with at least one incomplete trigger evaluation.
    pub limited_rule_indexes: Vec<u32>,
}

/// A compiled, stateful automod configuration for one Discord guild.
pub struct AutomodEngine {
    /// Enabled rules ordered by descending priority.
    rules: Vec<CompiledRule>,

    /// Shared regular-expression programs grouped by matching options.
    regex_groups: Vec<RegexGroup>,

    /// Shared literal matchers grouped by matching options.
    word_groups: Vec<WordGroup>,

    /// Inspection generation used to scan each shared matcher at most once per message.
    generation: u64,

    /// Approximate retained matcher memory reported to Repaint.
    memory_usage: usize,
}

/// One rule compiled into lookup-friendly scopes, triggers, and state.
struct CompiledRule {
    original_index: u32,
    match_mode: MatchMode,
    stop_processing: bool,
    affects_webhooks: bool,
    affects_administrators: bool,
    cooldown_ms: f64,
    scope: CompiledScope,
    triggers: Vec<CompiledTrigger>,
    cooldowns: Cooldowns,
}

/// Precomputed include and exclude sets for one rule.
struct CompiledScope {
    included_channel_ids: AHashSet<String>,
    excluded_channel_ids: AHashSet<String>,
    included_role_ids: AHashSet<String>,
    excluded_role_ids: AHashSet<String>,
    included_user_ids: AHashSet<String>,
    excluded_user_ids: AHashSet<String>,
}

/// A trigger representation optimized for repeated inspection.
enum CompiledTrigger {
    ExactWords {
        words: AHashSet<String>,
        case_sensitive: bool,
        normalize: bool,
        disguises: Disguises,
    },
    Words {
        group_index: usize,
        pattern_indexes: Vec<usize>,
        values: Vec<String>,
        disguises: Disguises,
    },
    Regex {
        group_index: usize,
        pattern_indexes: Vec<usize>,
        values: Vec<String>,
        disguises: Disguises,
    },
    Links {
        mode: LinkMode,
        domains: AHashSet<String>,
        include_subdomains: bool,
    },
    Mentions {
        maximum: u32,
        count_roles: bool,
        count_everyone: bool,
        count_duplicates: bool,
    },
    MessageSpam {
        amount: usize,
        window: SlidingWindow,
    },
    DuplicateSpam {
        amount: usize,
        case_sensitive: bool,
        window: SlidingWindow,
    },
    AttachmentSpam {
        amount: usize,
        window: SlidingWindow,
    },
    Caps {
        percentage: f64,
        minimum_characters: usize,
    },
    MessageLength {
        maximum: usize,
    },
    Content {
        allowed: AHashSet<ContentKind>,
    },
}

/// Builds one shared regular-expression group without duplicating patterns.
struct RegexGroupBuilder {
    key: RegexGroupKey,
    patterns: Vec<String>,
    indexes: AHashMap<String, usize>,
}

/// Builds one shared literal group without duplicating patterns.
struct WordGroupBuilder {
    key: WordGroupKey,
    patterns: Vec<String>,
    indexes: AHashMap<String, usize>,
}

/// Compiles configured triggers and reuses compatible native matchers.
struct TriggerCompiler {
    regex_group_indexes: AHashMap<RegexGroupKey, usize>,
    regex_group_builders: Vec<RegexGroupBuilder>,
    word_group_indexes: AHashMap<WordGroupKey, usize>,
    word_group_builders: Vec<WordGroupBuilder>,
}

impl AutomodEngine {
    /// Compiles one validated JSON automod configuration.
    ///
    /// Disabled configurations create an empty engine. Invalid matcher programs return a concise
    /// compilation error.
    pub fn new(config: String) -> EngineResult<Self> {
        let config = serde_json::from_str::<AutomodConfig>(&config)
            .map_err(|error| format!("The automod configuration is invalid: {error}"))?;

        if !config.enabled {
            return Ok(Self {
                rules: Vec::new(),
                regex_groups: Vec::new(),
                word_groups: Vec::new(),
                generation: 0,
                memory_usage: 0,
            });
        }

        Self::compile(config.rules)
    }

    /// Inspects one message and updates any applicable stateful windows.
    ///
    /// Rules run in descending priority order. A rule using `Any` stops after its first matching
    /// trigger, while `All` requires every trigger to match.
    pub fn inspect(&mut self, message: AutomodMessageInput) -> AutomodInspection {
        if self.rules.is_empty() {
            return AutomodInspection::default();
        }

        self.generation = self.generation.wrapping_add(1).max(1);
        let generation = self.generation;
        let mut context = MessageContext::new(&message);
        let mut matches = Vec::new();
        let mut regex_budget = WorkBudget::new(MAXIMUM_INSPECTION_WORK);
        let mut word_budget = WorkBudget::new(MAXIMUM_INSPECTION_WORK);
        let mut reading_budgets = ReadingBudgets {
            made: WorkBudget::new(MAXIMUM_MESSAGE_READING_BYTES),
            words: WorkBudget::new(MAXIMUM_MESSAGE_READING_WORK),
            regexes: WorkBudget::new(MAXIMUM_MESSAGE_READING_WORK),
        };
        let mut limited_rule_indexes = Vec::new();
        let mut cooldown_rules = Vec::new();
        let regex_groups = &mut self.regex_groups;
        let word_groups = &mut self.word_groups;

        for (rule_index, rule) in self.rules.iter_mut().enumerate() {
            if !rule.allows(&message)
                || rule.cooldowns.active(&message.author_id, message.timestamp)
            {
                continue;
            }

            let mut limited = false;
            let mut trigger_indexes = Vec::new();
            let mut trigger_values = Vec::new();

            for (trigger_index, trigger) in rule.triggers.iter_mut().enumerate() {
                let value = match inspect_trigger(TriggerInspection {
                    trigger,
                    context: &mut context,
                    regex_groups,
                    word_groups,
                    generation,
                    regex_budget: &mut regex_budget,
                    word_budget: &mut word_budget,
                    reading_budgets: &mut reading_budgets,
                }) {
                    Ok(value) => value,
                    Err(_) => {
                        limited = true;
                        if matches!(rule.match_mode, MatchMode::All) {
                            trigger_indexes.clear();
                            trigger_values.clear();
                            break;
                        }
                        continue;
                    }
                };

                match (rule.match_mode, value) {
                    (MatchMode::Any, Some(value)) => {
                        trigger_indexes.push(trigger_index as u32);
                        trigger_values.push(value);
                        break;
                    }
                    (MatchMode::Any, None) => {}
                    (MatchMode::All, Some(value)) => {
                        trigger_indexes.push(trigger_index as u32);
                        trigger_values.push(value);
                    }
                    (MatchMode::All, None) => {
                        trigger_indexes.clear();
                        trigger_values.clear();
                        break;
                    }
                }
            }

            if limited {
                limited_rule_indexes.push(rule.original_index);
            }
            if trigger_indexes.is_empty() {
                continue;
            }

            if rule.cooldown_ms > 0.0 {
                cooldown_rules.push(rule_index);
            }

            matches.push(AutomodNativeMatch {
                rule_index: rule.original_index,
                trigger_indexes,
                trigger_values,
            });

            if rule.stop_processing {
                break;
            }
        }

        for index in cooldown_rules {
            let rule = &mut self.rules[index];
            rule.cooldowns
                .set(&message.author_id, message.timestamp + rule.cooldown_ms);
        }
        AutomodInspection {
            matches,
            limited_rule_indexes,
        }
    }

    /// Returns the approximate bytes retained by native word and regex matchers.
    pub fn memory_usage(&self) -> usize {
        self.memory_usage
    }
}

impl AutomodEngine {
    fn compile(rules: Vec<RuleConfig>) -> EngineResult<Self> {
        if rules.len() > 50
            || rules.iter().map(|rule| rule.triggers.len()).sum::<usize>() > 100
            || rules
                .iter()
                .any(|rule| rule.triggers.is_empty() || rule.triggers.len() > 10)
        {
            return Err(
                "Automod permits at most 50 rules and 100 triggers, with 1 to 10 per rule."
                    .to_owned(),
            );
        }
        let mut enabled_rules = rules
            .into_iter()
            .enumerate()
            .filter(|(_, rule)| rule.enabled)
            .collect::<Vec<_>>();
        enabled_rules.sort_by(|(_, left), (_, right)| right.priority.cmp(&left.priority));

        let mut compiler = TriggerCompiler::new();
        let mut compiled_rules = Vec::with_capacity(enabled_rules.len());

        for (original_index, rule) in enabled_rules {
            let triggers = rule
                .triggers
                .into_iter()
                .map(|trigger| compiler.compile(trigger))
                .collect::<EngineResult<Vec<_>>>()?;

            compiled_rules.push(CompiledRule {
                original_index: original_index as u32,
                match_mode: rule.match_mode,
                stop_processing: rule.stop_processing,
                affects_webhooks: rule.affects_webhooks,
                affects_administrators: rule.affects_administrators,
                cooldown_ms: rule.cooldown_ms,
                scope: CompiledScope::new(rule.scope),
                triggers,
                cooldowns: Cooldowns::new(),
            });
        }

        let regex_count = compiler
            .regex_group_builders
            .iter()
            .map(|group| group.patterns.len())
            .sum::<usize>();
        if regex_count > 40 {
            return Err("Automod permits at most 40 unique regex programs.".to_owned());
        }
        let mut regex_memory = 0usize;
        for group in &compiler.regex_group_builders {
            for pattern in &group.patterns {
                if pattern.chars().count() > 260 {
                    return Err(
                        "Automod expressions may contain at most 260 characters.".to_owned()
                    );
                }
                regex_memory +=
                    repaint_regex::automod::validate_pattern(pattern, !group.key.case_sensitive)?;
            }
        }
        if regex_memory > 512 * 1024 {
            return Err("Automod regular expressions exceed the native memory budget.".to_owned());
        }
        let (regex_groups, word_groups) = compiler.finish()?;
        let memory_usage = regex_groups
            .iter()
            .map(RegexGroup::memory_usage)
            .sum::<usize>()
            + word_groups
                .iter()
                .map(WordGroup::memory_usage)
                .sum::<usize>();

        Ok(Self {
            rules: compiled_rules,
            regex_groups,
            word_groups,
            generation: 0,
            memory_usage,
        })
    }
}

impl TriggerCompiler {
    fn new() -> Self {
        Self {
            regex_group_indexes: AHashMap::new(),
            regex_group_builders: Vec::new(),
            word_group_indexes: AHashMap::new(),
            word_group_builders: Vec::new(),
        }
    }

    fn compile(&mut self, trigger: TriggerConfig) -> EngineResult<CompiledTrigger> {
        match trigger {
            TriggerConfig::Words {
                words,
                match_mode,
                case_sensitive,
                normalize,
                disguises,
            } => {
                let disguises = Disguises::from(disguises);
                // Each word is matched as written, and as messages are read when that differs.
                let forms = words
                    .into_iter()
                    .flat_map(|word| {
                        let word = normalize_text(&word, case_sensitive, normalize);
                        let read = read_entry(&word, case_sensitive, disguises);
                        let other = (read != word).then(|| (read, word.clone()));

                        std::iter::once((word.clone(), word)).chain(other)
                    })
                    .collect::<Vec<_>>();

                if match_mode == WordMatchMode::Exact {
                    return Ok(CompiledTrigger::ExactWords {
                        words: forms.into_iter().map(|(form, _)| form).collect(),
                        case_sensitive,
                        normalize,
                        disguises,
                    });
                }

                let key = WordGroupKey {
                    whole_word: match_mode == WordMatchMode::WholeWord,
                    case_sensitive,
                    normalize,
                };
                let group_index = get_word_group(
                    key,
                    &mut self.word_group_indexes,
                    &mut self.word_group_builders,
                );
                let builder = &mut self.word_group_builders[group_index];
                let pattern_indexes = forms
                    .iter()
                    .map(|(form, _)| {
                        insert_pattern(form, &mut builder.patterns, &mut builder.indexes)
                    })
                    .collect();
                // A match is reported as the configured word.
                let values = forms.into_iter().map(|(_, word)| word).collect();

                Ok(CompiledTrigger::Words {
                    group_index,
                    pattern_indexes,
                    values,
                    disguises,
                })
            }
            TriggerConfig::Regex {
                patterns,
                case_sensitive,
                normalize,
                disguises,
            } => {
                let key = RegexGroupKey {
                    case_sensitive,
                    normalize,
                };
                let group_index = get_regex_group(
                    key,
                    &mut self.regex_group_indexes,
                    &mut self.regex_group_builders,
                );
                let builder = &mut self.regex_group_builders[group_index];
                let pattern_indexes = patterns
                    .iter()
                    .map(|pattern| {
                        insert_pattern(pattern, &mut builder.patterns, &mut builder.indexes)
                    })
                    .collect();

                Ok(CompiledTrigger::Regex {
                    group_index,
                    pattern_indexes,
                    values: patterns,
                    disguises: disguises.into(),
                })
            }
            TriggerConfig::Links {
                mode,
                domains,
                include_subdomains,
            } => Ok(CompiledTrigger::Links {
                mode,
                domains: domains.into_iter().collect(),
                include_subdomains,
            }),
            TriggerConfig::Mentions {
                maximum,
                count_roles,
                count_everyone,
                count_duplicates,
            } => Ok(CompiledTrigger::Mentions {
                maximum,
                count_roles,
                count_everyone,
                count_duplicates,
            }),
            TriggerConfig::MessageSpam { amount, within_ms } => Ok(CompiledTrigger::MessageSpam {
                amount,
                window: SlidingWindow::new(within_ms, amount),
            }),
            TriggerConfig::DuplicateSpam {
                amount,
                within_ms,
                case_sensitive,
            } => Ok(CompiledTrigger::DuplicateSpam {
                amount,
                case_sensitive,
                window: SlidingWindow::new(within_ms, amount),
            }),
            TriggerConfig::AttachmentSpam { amount, within_ms } => {
                Ok(CompiledTrigger::AttachmentSpam {
                    amount,
                    window: SlidingWindow::new(within_ms, amount),
                })
            }
            TriggerConfig::Caps {
                percentage,
                minimum_characters,
            } => Ok(CompiledTrigger::Caps {
                percentage,
                minimum_characters,
            }),
            TriggerConfig::MessageLength { maximum } => {
                Ok(CompiledTrigger::MessageLength { maximum })
            }
            TriggerConfig::Content { allow } => Ok(CompiledTrigger::Content {
                allowed: allow.into_iter().collect(),
            }),
        }
    }

    fn finish(self) -> EngineResult<(Vec<RegexGroup>, Vec<WordGroup>)> {
        let regex_groups = self
            .regex_group_builders
            .into_iter()
            .map(|builder| RegexGroup::new(&builder.patterns, builder.key))
            .collect::<EngineResult<Vec<_>>>()?;
        let word_groups = self
            .word_group_builders
            .into_iter()
            .map(|builder| WordGroup::new(&builder.patterns, builder.key))
            .collect::<EngineResult<Vec<_>>>()?;

        Ok((regex_groups, word_groups))
    }
}

impl CompiledRule {
    fn allows(&self, message: &AutomodMessageInput) -> bool {
        if message.webhook {
            if !self.affects_webhooks {
                return false;
            }
        } else if message.author_bot {
            return false;
        }

        if message.administrator && !self.affects_administrators {
            return false;
        }

        self.scope.allows(message)
    }
}

impl CompiledScope {
    fn new(scope: ScopeConfig) -> Self {
        Self {
            included_channel_ids: scope.include_channels.into_iter().collect(),
            excluded_channel_ids: scope.exclude_channels.into_iter().collect(),
            included_role_ids: scope.include_roles.into_iter().collect(),
            excluded_role_ids: scope.exclude_roles.into_iter().collect(),
            included_user_ids: scope.include_users.into_iter().collect(),
            excluded_user_ids: scope.exclude_users.into_iter().collect(),
        }
    }

    fn allows(&self, message: &AutomodMessageInput) -> bool {
        if self.excluded_user_ids.contains(&message.author_id) {
            return false;
        }
        if !self.included_user_ids.is_empty()
            && !self.included_user_ids.contains(&message.author_id)
        {
            return false;
        }

        let channel_included = self.included_channel_ids.contains(&message.channel_id)
            || message
                .parent_channel_id
                .as_ref()
                .is_some_and(|id| self.included_channel_ids.contains(id));
        let channel_excluded = self.excluded_channel_ids.contains(&message.channel_id)
            || message
                .parent_channel_id
                .as_ref()
                .is_some_and(|id| self.excluded_channel_ids.contains(id));

        if channel_excluded || (!self.included_channel_ids.is_empty() && !channel_included) {
            return false;
        }

        let role_included = self.included_role_ids.contains(&message.guild_id)
            || message
                .role_ids
                .iter()
                .any(|id| self.included_role_ids.contains(id));
        let role_excluded = self.excluded_role_ids.contains(&message.guild_id)
            || message
                .role_ids
                .iter()
                .any(|id| self.excluded_role_ids.contains(id));

        !role_excluded && (self.included_role_ids.is_empty() || role_included)
    }
}

struct TriggerInspection<'a, 'message> {
    trigger: &'a mut CompiledTrigger,
    context: &'a mut MessageContext<'message>,
    regex_groups: &'a mut [RegexGroup],
    word_groups: &'a mut [WordGroup],
    generation: u64,
    regex_budget: &'a mut WorkBudget,
    word_budget: &'a mut WorkBudget,
    reading_budgets: &'a mut ReadingBudgets,
}

/// What all of one message's readings may cost, apart from the written content, so reading
/// through disguises never takes from scanning what was written.
struct ReadingBudgets {
    /// For making readings, by their length.
    made: WorkBudget,

    /// For scanning them with word matchers.
    words: WorkBudget,

    /// For scanning them with expressions.
    regexes: WorkBudget,
}

fn inspect_trigger(data: TriggerInspection<'_, '_>) -> Result<Option<String>, WorkLimit> {
    let TriggerInspection {
        trigger,
        context,
        regex_groups,
        word_groups,
        generation,
        regex_budget,
        word_budget,
        reading_budgets,
    } = data;
    if context.message.is_edit
        && matches!(
            trigger,
            CompiledTrigger::MessageSpam { .. }
                | CompiledTrigger::DuplicateSpam { .. }
                | CompiledTrigger::AttachmentSpam { .. }
        )
    {
        return Ok(None);
    }

    Ok(match trigger {
        CompiledTrigger::ExactWords {
            words,
            case_sensitive,
            normalize,
            disguises,
        } => {
            let (content, readings) = context.views(
                ViewKey {
                    case_sensitive: *case_sensitive,
                    normalize: *normalize,
                    disguises: *disguises,
                },
                &mut reading_budgets.made,
            );
            let matched = std::iter::once(content)
                .chain(
                    readings
                        .unwrap_or_default()
                        .iter()
                        .map(|reading| reading.text.as_str()),
                )
                .find(|view| words.contains(*view))
                .map(str::to_owned);

            if matched.is_none() {
                readings?;
            }
            matched
        }
        CompiledTrigger::Words {
            group_index,
            pattern_indexes,
            values,
            disguises,
        } => {
            let group = &mut word_groups[*group_index];
            let (content, readings) = context.views(
                ViewKey {
                    case_sensitive: group.case_sensitive,
                    normalize: group.normalize,
                    disguises: *disguises,
                },
                &mut reading_budgets.made,
            );
            let written = group.scan(content, generation, word_budget);
            let read = readings.and_then(|readings| {
                if readings.is_empty() {
                    return Ok(());
                }
                group.scan_readings(*disguises, readings, generation, &mut reading_budgets.words)
            });
            let outcome = written.and(read);

            let matched = pattern_indexes
                .iter()
                .position(|index| group.matched(*index, *disguises, generation))
                .map(|index| values[index].clone());
            // A positive match remains conclusive even if another program exhausted the scan.
            // Only an unset bit depends on successful completion of the whole group.
            if matched.is_none() {
                outcome?;
            }
            matched
        }
        CompiledTrigger::Regex {
            group_index,
            pattern_indexes,
            values,
            disguises,
        } => {
            let group = &mut regex_groups[*group_index];
            // The engine ignores case itself, so expressions read the content as it is cased.
            let (content, readings) = context.views(
                ViewKey {
                    case_sensitive: true,
                    normalize: group.normalize,
                    disguises: *disguises,
                },
                &mut reading_budgets.made,
            );
            let written = group.scan(content, generation, regex_budget);
            // The readings are scanned even when the written content wasn't finished: a match in
            // one of them still counts.
            let read = readings.and_then(|readings| {
                if readings.is_empty() {
                    return Ok(());
                }
                group.scan_readings(
                    *disguises,
                    readings,
                    generation,
                    &mut reading_budgets.regexes,
                )
            });
            let outcome = written.and(read);

            let matched = pattern_indexes
                .iter()
                .position(|index| group.matched(*index, *disguises, generation))
                .map(|index| values[index].clone());
            // A positive match remains conclusive even if another program exhausted the scan.
            // Only an unset bit depends on successful completion of the whole group.
            if matched.is_none() {
                outcome?;
            }
            matched
        }
        CompiledTrigger::Links {
            mode,
            domains,
            include_subdomains,
        } => context.links().values.iter().find_map(|link| {
            let listed = has_domain(domains, &link.host, *include_subdomains);
            let matched = match mode {
                LinkMode::Allow => !listed,
                LinkMode::Block => listed,
            };

            matched.then(|| link.href.clone())
        }),
        CompiledTrigger::Mentions {
            maximum,
            count_roles,
            count_everyone,
            count_duplicates,
        } => {
            let users = if *count_duplicates {
                context.repeated_mention_count()
            } else {
                context.message.mention_count
            };
            let roles = if *count_roles {
                context.message.role_mention_count
            } else {
                0
            };
            let everyone = u32::from(*count_everyone && context.message.mention_everyone);
            let total = users + roles + everyone;

            (total > *maximum).then(|| total.to_string())
        }
        CompiledTrigger::MessageSpam { amount, window } => {
            let count = window.add(&context.message.author_id, context.message.timestamp);
            (count >= *amount).then(|| count.to_string())
        }
        CompiledTrigger::DuplicateSpam {
            amount,
            case_sensitive,
            window,
        } => {
            let author_id = context.message.author_id.clone();
            let content = context.content(*case_sensitive, true);
            if content.is_empty() {
                return Ok(None);
            }

            let key = format!("{author_id}\0{content}");
            let count = window.add(&key, context.message.timestamp);
            (count >= *amount).then(|| count.to_string())
        }
        CompiledTrigger::AttachmentSpam { amount, window } => {
            let mut count = 0;
            for _ in 0..context.message.attachment_count {
                count = window.add(&context.message.author_id, context.message.timestamp);
            }

            (count >= *amount).then(|| count.to_string())
        }
        CompiledTrigger::Caps {
            percentage,
            minimum_characters,
        } => {
            let (letters, uppercase) = context.letter_counts();
            let actual = if letters == 0 {
                0.0
            } else {
                uppercase as f64 / letters as f64 * 100.0
            };

            (letters >= *minimum_characters && actual >= *percentage)
                .then(|| format!("{actual:.1}"))
        }
        CompiledTrigger::MessageLength { maximum } => {
            let length = context.character_count();
            (length > *maximum).then(|| length.to_string())
        }
        CompiledTrigger::Content { allowed } => {
            let attachment_count = context.message.attachment_count;
            let embed_count = context.message.embed_count;
            let links = context.links();

            if links.has_text && !allowed.contains(&ContentKind::Text) {
                Some("Text".to_owned())
            } else if !links.values.is_empty() && !allowed.contains(&ContentKind::Links) {
                Some("Links".to_owned())
            } else if attachment_count > 0 && !allowed.contains(&ContentKind::Attachments) {
                Some("Attachments".to_owned())
            } else if embed_count > 0 && !allowed.contains(&ContentKind::Embeds) {
                Some("Embeds".to_owned())
            } else {
                None
            }
        }
    })
}

fn get_regex_group(
    key: RegexGroupKey,
    indexes: &mut AHashMap<RegexGroupKey, usize>,
    builders: &mut Vec<RegexGroupBuilder>,
) -> usize {
    if let Some(index) = indexes.get(&key) {
        return *index;
    }

    let index = builders.len();
    builders.push(RegexGroupBuilder {
        key,
        patterns: Vec::new(),
        indexes: AHashMap::new(),
    });
    indexes.insert(key, index);
    index
}

fn get_word_group(
    key: WordGroupKey,
    indexes: &mut AHashMap<WordGroupKey, usize>,
    builders: &mut Vec<WordGroupBuilder>,
) -> usize {
    if let Some(index) = indexes.get(&key) {
        return *index;
    }

    let index = builders.len();
    builders.push(WordGroupBuilder {
        key,
        patterns: Vec::new(),
        indexes: AHashMap::new(),
    });
    indexes.insert(key, index);
    index
}

fn insert_pattern(
    pattern: &str,
    patterns: &mut Vec<String>,
    indexes: &mut AHashMap<String, usize>,
) -> usize {
    if let Some(index) = indexes.get(pattern) {
        return *index;
    }

    let index = patterns.len();
    let pattern = pattern.to_owned();
    patterns.push(pattern.clone());
    indexes.insert(pattern, index);
    index
}

fn normalize_text(value: &str, case_sensitive: bool, normalize: bool) -> String {
    let normalized = if normalize {
        value.nfkc().collect::<String>()
    } else {
        value.to_owned()
    };

    if case_sensitive {
        normalized
    } else {
        normalized.to_lowercase()
    }
}

fn has_domain(domains: &AHashSet<String>, host: &str, include_subdomains: bool) -> bool {
    if domains.contains(host) {
        return true;
    }
    if !include_subdomains {
        return false;
    }

    host.match_indices('.')
        .any(|(index, _)| domains.contains(&host[index + 1..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(content: &str, timestamp: f64) -> AutomodMessageInput {
        AutomodMessageInput {
            content: content.to_owned(),
            author_id: "100000000000000001".to_owned(),
            guild_id: "100000000000000002".to_owned(),
            channel_id: "100000000000000003".to_owned(),
            parent_channel_id: None,
            role_ids: Vec::new(),
            administrator: false,
            author_bot: false,
            webhook: false,
            mention_count: 0,
            role_mention_count: 0,
            mention_everyone: false,
            attachment_count: 0,
            embed_count: 0,
            timestamp,
            is_edit: false,
        }
    }

    fn engine(trigger: &str) -> AutomodEngine {
        AutomodEngine::new(format!(
            r#"{{
                "enabled": true,
                "rules": [{{
                    "enabled": true,
                    "priority": 0,
                    "match": "Any",
                    "stop_processing": true,
                    "affects_webhooks": false,
                    "affects_administrators": false,
                    "cooldown_ms": 0,
                    "scope": {{
                        "include_channels": [],
                        "exclude_channels": [],
                        "include_roles": [],
                        "exclude_roles": [],
                        "include_users": [],
                        "exclude_users": []
                    }},
                    "triggers": [{trigger}]
                }}]
            }}"#
        ))
        .expect("test configuration should compile")
    }

    fn rule(trigger: &str) -> String {
        format!(
            r#"{{
                "enabled": true,
                "priority": 0,
                "match": "Any",
                "stop_processing": true,
                "affects_webhooks": false,
                "affects_administrators": false,
                "cooldown_ms": 0,
                "scope": {{
                    "include_channels": [],
                    "exclude_channels": [],
                    "include_roles": [],
                    "exclude_roles": [],
                    "include_users": [],
                    "exclude_users": []
                }},
                "triggers": [{trigger}]
            }}"#
        )
    }

    /// A word trigger, with the named disguises on.
    fn words(words: &str, match_mode: &str, disguises: &[&str]) -> AutomodEngine {
        engine(&word_trigger(words, match_mode, disguises))
    }

    fn word_trigger(words: &str, match_mode: &str, disguises: &[&str]) -> String {
        format!(
            r#"{{
                "type": "Words",
                "words": {words},
                "match": "{match_mode}",
                "case_sensitive": false,
                "normalize": true{}
            }}"#,
            switches(disguises)
        )
    }

    fn expression(pattern: &str, disguises: &[&str]) -> AutomodEngine {
        engine(&format!(
            r#"{{
                "type": "Regex",
                "patterns": ["{pattern}"],
                "case_sensitive": false,
                "normalize": true{}
            }}"#,
            switches(disguises)
        ))
    }

    fn switches(disguises: &[&str]) -> String {
        disguises
            .iter()
            .map(|name| format!(r#", "{name}": true"#))
            .collect()
    }

    fn matches(engine: &mut AutomodEngine, content: &str) -> bool {
        let inspection = engine.inspect(message(content, 1.0));

        assert!(inspection.limited_rule_indexes.is_empty(), "{content}");
        !inspection.matches.is_empty()
    }

    const EVERY_DISGUISE: [&str; 4] = [
        "confusables",
        "hidden_characters",
        "leetspeak",
        "spaced_letters",
    ];

    #[test]
    fn sees_through_each_disguise_only_when_it_is_on() {
        let disguised = [
            ("confusables", "раураl"),
            ("hidden_characters", "pay\u{200B}pal"),
            ("leetspeak", "p4yp4l"),
            ("spaced_letters", "p a y p a l"),
        ];
        let list = r#"["paypal"]"#;

        for (name, content) in disguised {
            for match_mode in ["Contains", "WholeWord", "Exact"] {
                assert!(
                    !matches(&mut words(list, match_mode, &[]), content),
                    "{name} off, {match_mode}"
                );
                assert!(
                    matches(&mut words(list, match_mode, &[name]), content),
                    "{name} on, {match_mode}"
                );
                for (other, _) in disguised.iter().filter(|(other, _)| *other != name) {
                    assert!(
                        !matches(&mut words(list, match_mode, &[other]), content),
                        "{other} alone saw through {name}, {match_mode}"
                    );
                }
            }
        }
    }

    #[test]
    fn never_finds_a_word_across_two_words_run_together() {
        for match_mode in ["Contains", "WholeWord", "Exact"] {
            let mut engine = words(r#"["shit"]"#, match_mode, &EVERY_DISGUISE);

            assert!(!matches(&mut engine, "this hit"), "{match_mode}");
            assert!(!matches(&mut engine, "this,hit"), "{match_mode}");
            assert!(!matches(&mut engine, "this.hit hard"), "{match_mode}");
            assert!(matches(&mut engine, "s.h.i.t"), "{match_mode}");
        }

        let mut engine = expression("shit", &EVERY_DISGUISE);
        assert!(!matches(&mut engine, "this,hit"));
        assert!(matches(&mut engine, "oh $h1t"));
    }

    #[test]
    fn matches_expressions_through_disguises_only_when_on() {
        assert!(!matches(
            &mut expression("free\\\\s+nitro", &[]),
            "fr33 n1tr0"
        ));
        assert!(matches(
            &mut expression("free\\\\s+nitro", &["leetspeak"]),
            "fr33 n1tr0"
        ));
        // What is written still matches with a disguise on.
        assert!(matches(
            &mut expression("[0-9]{3}", &["leetspeak"]),
            "code 455"
        ));
    }

    #[test]
    fn reports_the_configured_word() {
        let mut engine = words(r#"["PayPal"]"#, "Contains", &EVERY_DISGUISE);
        let found = engine.inspect(message("my p4yp4l login", 1.0)).matches;

        assert_eq!(found[0].trigger_values, ["paypal"]);
    }

    #[test]
    fn keeps_entries_as_written() {
        // A digit in a configured word stays a digit.
        let mut engine = words(r#"["r34"]"#, "WholeWord", &EVERY_DISGUISE);

        assert!(matches(&mut engine, "some r34 art"));
        assert!(!matches(&mut engine, "the rea thing"));

        // A word that mixes alphabets matches both as written and as the word it imitates.
        let mut mixed = words(r#"["раураl"]"#, "Contains", &["confusables"]);
        assert!(matches(&mut mixed, "раураl"));
        assert!(matches(&mut mixed, "paypal"));
    }

    #[test]
    fn never_reads_ids_in_mentions_as_letters() {
        let mut engine = words(r#"["ass"]"#, "Contains", &EVERY_DISGUISE);

        assert!(!matches(
            &mut engine,
            "<@123455678901234567> hello <#990455123>"
        ));
        // Without a letter, digits and symbols are numbers and prices.
        assert!(!matches(&mut engine, "that cost $455 today"));
        assert!(matches(&mut engine, "@ss"));
    }

    #[test]
    fn matches_a_word_of_only_hidden_characters_as_written() {
        // Read as nothing, it would match every message.
        let mut engine = words("[\"\u{200B}\"]", "Contains", &["hidden_characters"]);

        assert!(!matches(&mut engine, "hello"));
    }

    #[test]
    fn leaves_ordinary_text_in_other_alphabets_unmatched() {
        let list = r#"["cop", "hot", "to"]"#;

        for content in ["это сор и нот", "το ονομα του", "これは日本語の文章です"]
        {
            assert!(
                !matches(&mut words(list, "Contains", &EVERY_DISGUISE), content),
                "{content}"
            );
        }
    }

    #[test]
    fn inspects_the_longest_message_through_every_disguise() {
        // The package accepts 8,001 UTF-16 units. Groups with different options each scan every
        // reading, so several are compiled together.
        let rules = [
            &EVERY_DISGUISE[..],
            &EVERY_DISGUISE[..3],
            &EVERY_DISGUISE[1..],
            &EVERY_DISGUISE[2..],
        ]
        .map(|disguises| {
            rule(&word_trigger(r#"["needle"]"#, "Contains", disguises))
                .replace(r#""stop_processing": true"#, r#""stop_processing": false"#)
        });
        let config = format!(r#"{{ "enabled": true, "rules": [{}] }}"#, rules.join(","));
        let inspect = |content: String| {
            AutomodEngine::new(config.clone())
                .unwrap()
                .inspect(message(&content, 1.0))
        };

        for filler in ["p4y n0w, o.k! ", "нoт b4d, o.k! ", "a b c d e f g! "] {
            let mut content: String = filler.chars().cycle().take(7_990).collect();
            content.push_str(" needle");

            let found = inspect(content.clone());
            assert!(found.limited_rule_indexes.is_empty(), "{filler}");
            assert_eq!(found.matches.len(), 4, "{filler}");

            // And finding nothing must finish too.
            let none = inspect(content.replace("needle", "thread"));
            assert!(none.limited_rule_indexes.is_empty(), "{filler}");
            assert!(none.matches.is_empty(), "{filler}");
        }
    }

    /// Several word rules at once: both match modes, with and without case.
    fn word_rules(settings: &[(&str, bool, &[&str])]) -> AutomodEngine {
        let rules: Vec<String> = settings
            .iter()
            .map(|(match_mode, case_sensitive, disguises)| {
                rule(&word_trigger(r#"["needle"]"#, match_mode, disguises))
                    .replace(
                        r#""case_sensitive": false"#,
                        &format!(r#""case_sensitive": {case_sensitive}"#),
                    )
                    .replace(r#""stop_processing": true"#, r#""stop_processing": false"#)
            })
            .collect();

        AutomodEngine::new(format!(
            r#"{{ "enabled": true, "rules": [{}] }}"#,
            rules.join(",")
        ))
        .unwrap()
    }

    /// As long a message as the package accepts, of characters up to three bytes.
    fn padded(filler: &str, ending: &str) -> String {
        let room = 8_000 - ending.encode_utf16().count();
        let mut units = 0;
        let mut content: String = filler
            .chars()
            .cycle()
            .take_while(|character| {
                units += character.len_utf16();
                units <= room
            })
            .collect();
        content.push_str(ending);
        content
    }

    #[test]
    fn padding_never_stops_a_disguised_word_being_found() {
        let every: &[&str] = &EVERY_DISGUISE;
        let rules = [
            ("Contains", false, every),
            ("WholeWord", false, every),
            ("Contains", true, every),
            ("WholeWord", true, every),
            ("Contains", false, &every[2..]),
        ];

        // Every disguise has something to read, so a message has as many readings as it can.
        for filler in [
            "漢字 p4y, o.k! \u{200B} нoт a b c ",
            "漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢 p4y, o.k! нoт a b c \u{200B}",
            "ａ ｂ ｃ ４ , . ! \u{200B}ｏ.ｋ ",
            "\u{200B}\u{200B}\u{200B}\u{200B}4 a. b. c. o,k р ",
            "a ! b ! c ! d4 ",
        ] {
            let inspection =
                word_rules(&rules).inspect(message(&padded(filler, " end n e e d l 3"), 1.0));

            assert!(inspection.limited_rule_indexes.is_empty(), "{filler}");
            assert_eq!(inspection.matches.len(), rules.len(), "{filler}");
        }
    }

    #[test]
    fn one_rules_disguises_never_change_what_another_matches() {
        let content = padded("漢漢漢漢漢漢漢漢漢漢漢漢 p4y, o.k! нoт a b c ", " needle");
        let alone = word_rules(&[("Contains", false, &[])]).inspect(message(&content, 1.0));
        let every: &[&str] = &EVERY_DISGUISE;
        let beside = word_rules(&[
            ("Contains", false, &[]),
            ("Contains", false, every),
            ("Contains", false, &every[1..]),
            ("Contains", false, &every[2..]),
        ])
        .inspect(message(&content, 1.0));

        assert_eq!(alone.matches.len(), 1);
        assert!(beside.limited_rule_indexes.is_empty());
        assert!(beside.matches.iter().any(|found| found.rule_index == 0));

        // A rule without disguises doesn't borrow another's readings.
        let borrowed = word_rules(&[("Contains", false, every), ("Contains", false, &[])])
            .inspect(message("n33dl3", 1.0));
        let found: Vec<u32> = borrowed
            .matches
            .iter()
            .map(|found| found.rule_index)
            .collect();

        assert_eq!(found, [0]);
    }

    #[test]
    fn expressions_with_different_disguises_share_the_written_scan() {
        // Three expression rules that differ only in disguises cost the written budget once, as
        // they would with none.
        let patterns = r#"["\\bneedle\\b","n[a-z]{0,30}edle","\\w+@\\w+"]"#;
        let content = padded("plain words only here ", " free needle");
        let every: &[&str] = &EVERY_DISGUISE;
        let build = |combos: [&[&str]; 3]| {
            let rules: Vec<String> = combos
                .iter()
                .map(|disguises| {
                    rule(&format!(
                        r#"{{"type":"Regex","patterns":{patterns},"case_sensitive":false,"normalize":true{}}}"#,
                        switches(disguises)
                    ))
                    .replace(r#""stop_processing": true"#, r#""stop_processing": false"#)
                })
                .collect();

            AutomodEngine::new(format!(
                r#"{{ "enabled": true, "rules": [{}] }}"#,
                rules.join(",")
            ))
            .unwrap()
        };

        for combos in [[&[][..]; 3], [every, &every[1..], &every[2..]]] {
            let inspection = build(combos).inspect(message(&content, 1.0));

            assert!(inspection.limited_rule_indexes.is_empty());
            assert_eq!(inspection.matches.len(), 3);
        }
    }

    /// The most a server's rules can ask for: 100 triggers, 40 of them expressions, each with
    /// its own mix of matching options and disguises.
    fn every_option_at_once() -> AutomodEngine {
        let disguises = |index: usize| -> Vec<&str> {
            (0..4)
                .filter(|bit| (index % 15 + 1) & (1 << bit) != 0)
                .map(|bit| EVERY_DISGUISE[bit])
                .collect()
        };
        let cased = |trigger: String, case_sensitive: bool| {
            trigger.replace(
                r#""case_sensitive": false"#,
                &format!(r#""case_sensitive": {case_sensitive}"#),
            )
        };
        let expressions = (0..40).map(|index| {
            let trigger = format!(
                r#"{{"type":"Regex","patterns":["\\bneedle{}\\b"],"case_sensitive": false,"normalize": {}{}}}"#,
                index % 3,
                index >= 30,
                switches(&disguises(index))
            );

            cased(trigger, index / 15 % 2 == 1)
        });
        let words = (0..60).map(|index| {
            let mode = if index / 15 % 2 == 0 {
                "Contains"
            } else {
                "WholeWord"
            };

            cased(
                word_trigger(r#"["needle"]"#, mode, &disguises(index)),
                index / 30 == 1,
            )
        });
        let triggers: Vec<String> = expressions.chain(words).collect();
        let rules: Vec<String> = triggers
            .chunks(10)
            .map(|ten| {
                rule(&ten.join(","))
                    .replace(r#""stop_processing": true"#, r#""stop_processing": false"#)
            })
            .collect();

        AutomodEngine::new(format!(
            r#"{{ "enabled": true, "rules": [{}] }}"#,
            rules.join(",")
        ))
        .unwrap()
    }

    #[test]
    fn one_message_costs_a_bounded_amount_however_rules_are_set_up() {
        // A server shares its worker with others, so what one message can cost has to be capped.
        // On the machine this was measured on, the worst took about 130 ms in a release build.
        let mut engine = every_option_at_once();

        for filler in [
            "漢字 p4y, o.k! \u{200B} нoт a b c ",
            "漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢 p4y, o.k! нoт a b c \u{200B}",
            "p4y n0w, o.k! a b c ",
            // One character that normalizes to eighteen.
            "ﷺ p4 a b c o.k ",
        ] {
            let content = padded(filler, " end n o t h i n g");
            let started = std::time::Instant::now();
            let inspection = engine.inspect(message(&content, 1.0));
            let took = started.elapsed();

            assert!(inspection.matches.is_empty(), "{filler}");
            // Generous, for a slower machine. A debug build is far slower and isn't held to it.
            if !cfg!(debug_assertions) {
                assert!(
                    took < std::time::Duration::from_secs(1),
                    "{filler}: {took:?}"
                );
            }
        }
    }

    #[test]
    fn a_check_past_the_limits_is_reported_unfinished_rather_than_clean() {
        let content = padded(
            "漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢漢 p4y, o.k! нoт a b c \u{200B}",
            " end n o t h i n g",
        );
        let inspection = every_option_at_once().inspect(message(&content, 1.0));

        assert!(!inspection.limited_rule_indexes.is_empty());
    }

    #[test]
    fn matches_normalized_words() {
        let mut engine = engine(
            r#"{
                "type": "Words",
                "words": ["hello"],
                "match": "WholeWord",
                "case_sensitive": false,
                "normalize": true
            }"#,
        );

        let matches = engine.inspect(message("Well, HELLO there.", 1.0)).matches;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].trigger_values, ["hello"]);
    }

    #[test]
    fn matches_stateful_message_spam() {
        let mut engine = engine(
            r#"{
                "type": "MessageSpam",
                "amount": 3,
                "within_ms": 1000
            }"#,
        );

        assert!(engine.inspect(message("one", 1.0)).matches.is_empty());
        assert!(engine.inspect(message("two", 2.0)).matches.is_empty());
        assert_eq!(engine.inspect(message("three", 3.0)).matches.len(), 1);
    }

    #[test]
    fn matches_regular_expressions() {
        let mut engine = engine(
            r#"{
                "type": "Regex",
                "patterns": ["\\bfoo-[0-9]+\\b"],
                "case_sensitive": false,
                "normalize": true
            }"#,
        );

        let matches = engine.inspect(message("A FOO-42 appeared.", 1.0)).matches;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].trigger_values, [r"\bfoo-[0-9]+\b"]);
    }

    #[test]
    fn matches_links_and_content_kinds() {
        let rules = format!(
            "{},{}",
            rule(
                r#"{
                    "type": "Links",
                    "mode": "Block",
                    "domains": ["example.com"],
                    "include_subdomains": true
                }"#,
            ),
            rule(
                r#"{
                    "type": "Content",
                    "allow": ["Links"]
                }"#,
            )
        );
        let config = format!(r#"{{ "enabled": true, "rules": [{rules}] }}"#);
        let mut engine = AutomodEngine::new(config).unwrap();

        let matches = engine
            .inspect(message("text https://sub.example.com/path", 1.0))
            .matches;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].trigger_values, ["https://sub.example.com/path"]);
    }

    #[test]
    fn matches_all_stateless_triggers() {
        let config = r#"{
            "enabled": true,
            "rules": [{
                "enabled": true,
                "priority": 0,
                "match": "All",
                "stop_processing": true,
                "affects_webhooks": false,
                "affects_administrators": false,
                "cooldown_ms": 0,
                "scope": {
                    "include_channels": [],
                    "exclude_channels": [],
                    "include_roles": [],
                    "exclude_roles": [],
                    "include_users": [],
                    "exclude_users": []
                },
                "triggers": [
                    {
                        "type": "Mentions",
                        "maximum": 1,
                        "count_roles": true,
                        "count_everyone": true,
                        "count_duplicates": true
                    },
                    { "type": "Caps", "percentage": 80, "minimum_characters": 4 },
                    { "type": "MessageLength", "maximum": 10 }
                ]
            }]
        }"#;
        let mut engine = AutomodEngine::new(config.to_owned()).unwrap();
        let mut input = message(
            "LOUD MESSAGE <@100000000000000004> <@100000000000000004>",
            1.0,
        );

        input.mention_count = 1;
        let matches = engine.inspect(input).matches;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].trigger_indexes, [0, 1, 2]);
    }

    #[test]
    fn matches_duplicate_and_attachment_spam() {
        let rules = format!(
            "{},{}",
            rule(
                r#"{
                    "type": "DuplicateSpam",
                    "amount": 2,
                    "within_ms": 1000,
                    "case_sensitive": false
                }"#,
            ),
            rule(
                r#"{
                    "type": "AttachmentSpam",
                    "amount": 2,
                    "within_ms": 1000
                }"#,
            )
        );
        let config = format!(r#"{{ "enabled": true, "rules": [{rules}] }}"#);
        let mut engine = AutomodEngine::new(config).unwrap();

        assert!(engine.inspect(message("SAME", 1.0)).matches.is_empty());

        let duplicate = engine.inspect(message("same", 2.0)).matches;
        assert_eq!(duplicate.len(), 1);

        let mut attachment = message("different", 3.0);
        attachment.attachment_count = 2;
        let attachment = engine.inspect(attachment).matches;
        assert_eq!(attachment.len(), 1);
    }

    #[test]
    fn applies_cooldowns() {
        let config = r#"{
            "enabled": true,
            "rules": [{
                "enabled": true,
                "priority": 0,
                "match": "Any",
                "stop_processing": true,
                "affects_webhooks": false,
                "affects_administrators": false,
                "cooldown_ms": 1000,
                "scope": {
                    "include_channels": [],
                    "exclude_channels": [],
                    "include_roles": [],
                    "exclude_roles": [],
                    "include_users": [],
                    "exclude_users": []
                },
                "triggers": [{ "type": "MessageLength", "maximum": 0 }]
            }]
        }"#;
        let mut engine = AutomodEngine::new(config.to_owned()).unwrap();

        assert_eq!(engine.inspect(message("x", 1.0)).matches.len(), 1);
        assert!(engine.inspect(message("x", 500.0)).matches.is_empty());
        assert_eq!(engine.inspect(message("x", 1001.0)).matches.len(), 1);
    }

    #[test]
    fn preserves_original_indexes_after_priority_sorting() {
        let low = rule(r#"{ "type": "MessageLength", "maximum": 0 }"#)
            .replace(r#""stop_processing": true"#, r#""stop_processing": false"#);
        let high = rule(r#"{ "type": "MessageLength", "maximum": 0 }"#)
            .replace(r#""priority": 0"#, r#""priority": 10"#);
        let config = format!(r#"{{ "enabled": true, "rules": [{low},{high}] }}"#);
        let mut engine = AutomodEngine::new(config).unwrap();

        let matches = engine.inspect(message("x", 1.0)).matches;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].rule_index, 1);
    }

    #[test]
    fn distinguishes_bots_from_allowed_webhooks() {
        let configured = rule(r#"{ "type": "MessageLength", "maximum": 0 }"#).replace(
            r#""affects_webhooks": false"#,
            r#""affects_webhooks": true"#,
        );
        let config = format!(r#"{{ "enabled": true, "rules": [{configured}] }}"#);
        let mut engine = AutomodEngine::new(config).unwrap();
        let mut bot = message("x", 1.0);

        bot.author_bot = true;
        assert!(engine.inspect(bot).matches.is_empty());

        let mut webhook = message("x", 2.0);
        webhook.author_bot = true;
        webhook.webhook = true;
        assert_eq!(engine.inspect(webhook).matches.len(), 1);
    }

    #[test]
    fn respects_channel_scope() {
        let config = r#"{
            "enabled": true,
            "rules": [{
                "enabled": true,
                "priority": 0,
                "match": "Any",
                "stop_processing": true,
                "affects_webhooks": false,
                "affects_administrators": false,
                "cooldown_ms": 0,
                "scope": {
                    "include_channels": ["100000000000000004"],
                    "exclude_channels": [],
                    "include_roles": [],
                    "exclude_roles": [],
                    "include_users": [],
                    "exclude_users": []
                },
                "triggers": [{ "type": "MessageLength", "maximum": 0 }]
            }]
        }"#;
        let mut engine = AutomodEngine::new(config.to_owned()).unwrap();

        assert!(engine.inspect(message("x", 1.0)).matches.is_empty());
    }
}
