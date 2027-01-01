//! A server's own rules: what they check, and what they do about a match.

use std::{
    cmp::Reverse,
    io,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use repaint_automod::{
    AutomodError, AutomodInspection, AutomodMessageInput, CompiledRules, Threads,
};
use repaint_config::{
    Delivery, ReplyDelivery,
    automod::{
        Action, CreateInfractions, FollowUpAction, NameAction, NameRule, NameTrigger, PostMessage,
        SendMessage, TriggerMatch,
    },
    dictionaries::{Dictionary, Holds},
    read_dictionaries,
    tiers::Limit,
};
use repaint_database::tables::{AuditActorType, InfractionAction};
use repaint_responses::{Object, Rendered};
use repaint_service::error;
use repaint_text::{PatternSet, length, parse_duration};
use serde::Deserialize;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        actions::RoleChange,
        audit_log::{self, Actor, Event},
        cache::or_default,
        error_log::{Problem, Report},
        handling::{Failure, IncomingMessage, Place},
        infractions::{Automatic, Person, until},
        logging::{Category, message_url},
        names::{NameCheck, neutral_nickname},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, Recent, UserId, cut, lock},
        variables::object,
    },
};

/// The most of a match or message that messages show.
const MAX_SHOWN: usize = 1_000;

/// What one of a rule's triggers found.
pub struct Match {
    /// What settings call the trigger.
    pub kind: String,
    pub value: String,
}

pub struct Automod {
    threads: Threads,
    /// When each member was last acted on for one of Discord's own rules.
    native: Recent<(GuildId, String, UserId)>,
    /// Which names each rule has already dealt with.
    pub handled_names: Recent<(GuildId, UserId, String, String)>,
    /// What's been put in servers' error logs, since a busy server would fill its own.
    problems: Recent<(GuildId, Problem, Option<String>)>,
    failures: Recent<()>,
}

impl Automod {
    pub fn stats(&self) -> repaint_automod::Stats {
        self.threads.stats()
    }

    /// Starts the threads that check messages.
    pub fn start() -> io::Result<Self> {
        Ok(Self {
            threads: Threads::start(None)?,
            native: Recent::new(10_000),
            handled_names: Recent::new(10_000),
            problems: Recent::new(1_000),
            failures: Recent::new(1),
        })
    }
}

/// Gets the start of something long, for messages.
fn start(text: &str) -> String {
    if length(text) <= MAX_SHOWN {
        return text.to_owned();
    }
    format!("{}…", cut(text, MAX_SHOWN - 1))
}

// One server's rules, ready to check messages and names with.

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
        let mut known = lock(&self.messages);
        if let Some(rules) = &*known {
            return Ok(Arc::clone(rules));
        }
        let rules = Arc::new(compile(settings, threads)?);
        *known = Some(Arc::clone(&rules));
        Ok(rules)
    }

    /// Forgets the message rules after the engine lost them.
    pub fn forget_messages(&self) {
        let mut known = lock(&self.messages);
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
            let entries: Vec<_> = read_dictionaries(dictionaries, ids, holds)
                .entries
                .into_iter()
                .map(str::to_owned)
                .collect();
            (!entries.is_empty()).then_some((trigger, entries))
        })
        .collect();

    can_match(rule.r#match, triggers.len(), rule.triggers.len()).then_some(triggers)
}

/// Puts what a message trigger looks for into it, or gets false if there's nothing.
pub(crate) fn fill(trigger: &mut Value, dictionaries: &[Dictionary]) -> bool {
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
        let mut written =
            serde_json::to_value(rule).map_err(|error| AutomodError::Invalid(error.to_string()))?;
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

// Checks messages.

/// How often the same problem is put in a server's error log.
const PROBLEM_EVERY: Duration = Duration::from_secs(30);

impl App {
    /// Checks a message against its server's rules, and does what they say.
    ///
    /// # Returns
    ///
    /// Whether nothing else should be done with the message.
    pub async fn check_message(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
        is_edit: bool,
    ) -> bool {
        let (rules, inspection) = match self.inspect(settings, message, is_edit).await {
            Ok(Some(inspected)) => inspected,
            Ok(None) => return false,
            // It's let through, since that's better than losing every message.
            Err(error) => {
                let problem = match error {
                    AutomodError::Invalid(_) => Problem::AutomodConfiguration,
                    AutomodError::Overloaded(_) => Problem::AutomodCapacity,
                    AutomodError::Failed(_) => {
                        // The next message compiles them again.
                        settings.automod.forget_messages();
                        if self.automod.failures.claim((), PROBLEM_EVERY) {
                            error!("Automod let a message through: {error}");
                        }
                        return false;
                    }
                };

                self.report_inspection(message, problem, None);
                return false;
            }
        };

        let rule_at = |index: u32| {
            let engine_rule = rules.rules.get(index as usize)?;
            Some((engine_rule, &settings.data.automod.rules[engine_rule.index]))
        };
        for (_, rule) in inspection
            .limited_rule_indexes
            .iter()
            .filter_map(|index| rule_at(*index))
        {
            self.report_inspection(message, Problem::AutomodWorkLimit, Some(&rule.id));
        }

        let mut is_blocked = false;
        let mut subject = Subject {
            person: match &message.member {
                Some(member) => Person::Member(Arc::clone(member)),
                None => Person::User(Arc::clone(&message.author)),
            },
            is_looked_up: message.member.is_some(),
            is_deleted: false,
        };

        for found in inspection.matches {
            let Some((engine_rule, rule)) = rule_at(found.rule_index) else {
                continue;
            };

            let triggers = found.trigger_indexes.iter().zip(found.trigger_values);
            let matches: Vec<_> = triggers
                .filter_map(|(index, value)| {
                    let kind = engine_rule.triggers.get(*index as usize)?.clone();
                    Some(Match { kind, value })
                })
                .collect();

            let steps = rule.actions.iter().map(Step::from);
            is_blocked |= steps
                .clone()
                .any(|step| matches!(step, Step::Delete) || step.removes());
            let mut variables = object!({
                "automod_rule_id": rule.id,
                "automod_rule_name": rule.name,
                "automod_native_trigger_type": null,
                "automod_native_alert_message_id": null,
                "automod_native_action": null,
                "automod_matched_keyword": null,
                "automod_matched_content": null,
                "automod_name": null,
                "message_id": message.id,
                "message_channel_id": message.channel_id,
                "message_content": start(&message.full_text()),
                "message_url": message.url(),
                "message_attachment_count": message.all_attachments().count(),
                "message_mention_count": message.mentions().len() + message.mentioned_roles().len(),
            });

            variables.extend(summary(&matches));
            let context = Context {
                settings,
                rule_id: &rule.id,
                rule_name: &rule.name,
                channel_id: Some(message.channel_id),
                message_id: Some(message.id),
                variables,
                operation: "Could not execute an automod action.",
            };

            self.run_steps(&context, &mut subject, steps).await;
        }

        is_blocked
    }

    async fn inspect(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
        is_edit: bool,
    ) -> Result<Option<(Arc<MessageRules>, AutomodInspection)>, AutomodError> {
        let rules = settings.automod.messages(settings, &self.automod.threads)?;
        let Some(engine) = &rules.engine else {
            return Ok(None);
        };

        let guild_id = settings.id;
        let member = message.member.as_deref();
        let channel = self.cache.channel(guild_id, message.channel_id);
        let parent_id = channel.and_then(|channel| channel.parent_id);
        let is_administrator = member.is_some_and(|member| {
            let permissions = self.cache.permissions(guild_id, member);
            permissions.contains(Permissions::ADMINISTRATOR)
        });

        let roles = member.map(|member| &*member.roles).unwrap_or_default();
        let count = |count: usize| u32::try_from(count).unwrap_or(u32::MAX);
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        let inspection = engine.inspect(AutomodMessageInput {
            content: message.full_text().into_owned(),
            author_id: message.author.id.to_string(),
            guild_id: guild_id.to_string(),
            channel_id: message.channel_id.to_string(),
            parent_channel_id: parent_id.map(|id| id.to_string()),
            role_ids: roles.iter().map(ToString::to_string).collect(),
            administrator: is_administrator,
            author_bot: message.author.bot,
            webhook: message.webhook_id.is_some(),
            mention_count: count(message.mentions().len()),
            role_mention_count: count(message.mentioned_roles().len()),
            mention_everyone: message.mention_everyone,
            attachment_count: count(message.all_attachments().count()),
            embed_count: count(message.embed_count()),
            timestamp: now.unwrap_or_default().as_millis() as f64,
            is_edit,
        })?;

        let inspection = inspection.await?;

        Ok(Some((rules, inspection)))
    }

    fn report_inspection(
        &self,
        message: &IncomingMessage,
        problem: Problem,
        rule_id: Option<&str>,
    ) {
        let guild_id = message.guild_id;
        let key = (guild_id, problem, rule_id.map(str::to_owned));
        if self.automod.problems.claim(key, PROBLEM_EVERY) {
            let operation = "Inspect a message against automod.";
            self.errors.record(Report {
                channel_id: Some(message.channel_id),
                rule_id,
                ..Report::new(guild_id, problem, operation)
            });
        }
    }
}

// What rules do about a match.

/// One of a rule's actions, whichever kind of rule has it.
#[derive(Clone, Copy)]
pub enum Step<'a> {
    Delete,
    Post(&'a PostMessage),
    Alert(&'a SendMessage),
    Tell(&'a SendMessage),
    Punish(&'a CreateInfractions),
    Roles(RoleChange, &'a [String]),
    Rename,
}

macro_rules! steps {
    ($kind:ident: $($own:pat => $step:expr),*) => {
        impl<'a> From<&'a $kind> for Step<'a> {
            fn from(action: &'a $kind) -> Self {
                match action {
                    $kind::Alert(own) => Self::Alert(own),
                    $kind::DirectMessage(own) => Self::Tell(own),
                    $kind::CreateInfractions(own) => Self::Punish(own),
                    $kind::AddRoles(own) => Self::Roles(RoleChange::Add, &own.roles),
                    $kind::RemoveRoles(own) => Self::Roles(RoleChange::Remove, &own.roles),
                    $kind::SetRoles(own) => Self::Roles(RoleChange::Set, &own.roles),
                    $($own => $step,)*
                }
            }
        }
    };
}
steps!(Action: Action::Delete(_) => Self::Delete, Action::CreateMessage(own) => Self::Post(own));
steps!(FollowUpAction: FollowUpAction::CreateMessage(own) => Self::Post(own));
steps!(NameAction: NameAction::Rename(_) => Self::Rename);

impl Step<'_> {
    /// What the settings call it.
    fn name(&self) -> &'static str {
        match self {
            Self::Delete => "Delete",
            Self::Post(_) => "CreateMessage",
            Self::Alert(_) => "Alert",
            Self::Tell(_) => "DirectMessage",
            Self::Punish(_) => "CreateInfractions",
            Self::Roles(RoleChange::Add, _) => "AddRoles",
            Self::Roles(RoleChange::Remove, _) => "RemoveRoles",
            Self::Roles(RoleChange::Set, _) => "SetRoles",
            Self::Rename => "Rename",
        }
    }

    /// Whether it takes the member out of the server.
    pub fn removes(&self) -> bool {
        matches!(self, Self::Punish(own) if own.kick.is_some() || own.ban.is_some())
    }

    fn needs_member(&self) -> bool {
        matches!(self, Self::Rename | Self::Punish(_) | Self::Roles(..))
    }
}

/// Something that matched a rule.
pub struct Context<'a> {
    pub settings: &'a Arc<GuildSettings>,
    pub rule_id: &'a str,
    pub rule_name: &'a str,
    pub channel_id: Option<ChannelId>,
    pub message_id: Option<MessageId>,
    /// What messages can say about it, besides whoever it was.
    pub variables: Object,
    /// What reports say Repaint was doing when an action fails.
    pub operation: &'static str,
}

/// Whoever matched, and what has been done about it so far.
pub struct Subject {
    pub person: Person,
    /// Whether it's certain that someone who isn't a member here isn't one.
    pub is_looked_up: bool,
    pub is_deleted: bool,
}

impl Subject {
    pub fn known(person: Person) -> Self {
        Self {
            person,
            is_looked_up: true,
            is_deleted: false,
        }
    }
}

impl Context<'_> {
    fn place(&self, subject: &Subject) -> Place<'_> {
        Place {
            channel_id: self.channel_id,
            rule_id: Some(self.rule_id),
            ..Place::member(self.settings.id, subject.person.id())
        }
    }

    fn actor(&self) -> Actor {
        Actor {
            id: Some(self.rule_id.to_owned()),
            name: Some(self.rule_name.to_owned()),
            ..Actor::of(AuditActorType::Automod)
        }
    }
}

/// Describes matches on separate lines.
pub fn summary(matches: &[Match]) -> Object {
    let kinds: Vec<_> = matches.iter().map(|found| found.kind.as_str()).collect();
    let lines: Vec<_> = matches
        .iter()
        .map(|found| format!("{}: {}", found.kind, found.value))
        .collect();
    crate::lib::variables::object!({
        "automod_trigger_types": kinds.join(", "),
        "automod_matches": start(&lines.join("\n")),
    })
}

impl App {
    /// Runs a rule's actions in order. One that fails is reported, and doesn't stop the rest.
    pub async fn run_steps<'a>(
        self: &Arc<Self>,
        context: &Context<'_>,
        subject: &mut Subject,
        steps: impl Iterator<Item = Step<'a>>,
    ) {
        for step in steps {
            if let Err(failure) = self.run_step(context, subject, step).await {
                let place = Place {
                    command: Some(step.name()),
                    ..context.place(subject)
                };
                self.report(&failure, context.operation, place);
            }
        }
    }

    async fn run_step(
        self: &Arc<Self>,
        context: &Context<'_>,
        subject: &mut Subject,
        step: Step<'_>,
    ) -> Result<(), Failure> {
        let guild_id = context.settings.id;
        if step.needs_member() && !subject.is_looked_up {
            let member = self.discord.member(guild_id, subject.person.id()).await?;
            if let Some(member) = member {
                subject.person = Person::Member(member);
            }
            subject.is_looked_up = true;
        }

        let reason = format!("Automod rule: {}", context.rule_name);
        match step {
            Step::Delete => {
                let place = context.channel_id.zip(context.message_id);
                if let Some((channel_id, id)) = place.filter(|_| !subject.is_deleted) {
                    self.delete_for(None, channel_id, id).await?;
                    let action = audit_log::Action::MessageDeleted;
                    self.audit.record(Event {
                        target_id: Some(subject.person.id()),
                        channel_id: Some(channel_id),
                        count: Some(1),
                        ..Event::new(guild_id, action, context.actor())
                    });
                }

                subject.is_deleted = true;
            }
            Step::Post(own) => {
                let variables = self.rule_variables(context, subject);
                let operation = "Render an automod message.";
                let body = self.rule_message(context, &own.message_id, &variables, operation)?;

                if let Some(body) = body {
                    let ReplyDelivery {
                        channel_id,
                        reference_id,
                        delete_after_ms,
                    } = own.delivery.clone();
                    let delivery = Delivery {
                        channel_id,
                        reference_id,
                        delete_after_ms,
                    };
                    self.post_action_message(guild_id, &delivery, body, &variables)
                        .await?;
                }
            }
            Step::Tell(own) => {
                let variables = self.rule_variables(context, subject);
                let operation = "Render an automod direct message.";
                let body = self.rule_message(context, &own.message_id, &variables, operation)?;
                if let Some(body) = body {
                    // Many people don't accept messages.
                    let _ = self.discord.message_user(subject.person.id(), &body).await;
                }
            }
            Step::Alert(own) => {
                let webhooks = Category::Automod.webhooks(&context.settings.data.logging);
                if webhooks.is_empty() {
                    return Ok(());
                }

                let variables = self.rule_variables(context, subject);
                let operation = "Render an automod alert.";
                let body = self.rule_message(context, &own.message_id, &variables, operation)?;

                if let Some(body) = body {
                    let place = Place {
                        rule_id: Some(context.rule_id),
                        ..Place::server(guild_id)
                    };
                    let operation = "Send an automod alert.";
                    self.post_to_webhooks(webhooks, &body, &[], place, operation)
                        .await;
                }
            }
            Step::Punish(own) => self.punish_for_rule(context, subject, own).await,
            Step::Roles(change, roles) => {
                if let Some(member) = subject.person.member() {
                    let changed = self.change_roles(guild_id, member, change, roles, &reason);
                    // Later changes build on this one, since each replaces the whole list.
                    subject.person = Person::Member(changed.await?);
                }
            }
            Step::Rename => {
                if let Some(member) = subject.person.member() {
                    let settings = context.settings;
                    let nickname = neutral_nickname()?;
                    let why = format!("The name matched the \"{}\" rule.", context.rule_name);
                    let renamed = self.replace_name(settings, member, &nickname, &why, &reason);
                    if let Some(renamed) = renamed.await? {
                        subject.person = Person::Member(renamed);
                    }
                }
            }
        }

        Ok(())
    }

    fn rule_variables(&self, context: &Context<'_>, subject: &Subject) -> Object {
        let mut variables = self.describe("target", context.settings.id, &subject.person);
        variables.extend(context.variables.clone());
        variables
    }

    /// Fills in one of the server's automod messages, or none when there's nothing to send.
    fn rule_message(
        &self,
        context: &Context<'_>,
        id: &str,
        variables: &Object,
        operation: &str,
    ) -> Result<Option<Object>, Failure> {
        let settings = context.settings;
        match settings.render_automod(id, variables.clone())? {
            Some(Rendered::Ready { body, .. }) => Ok(Some(body)),
            Some(Rendered::Invalid(_)) => {
                self.errors.record(Report {
                    channel_id: context.channel_id,
                    rule_id: Some(context.rule_id),
                    ..Report::new(settings.id, Problem::InvalidResponse, operation)
                });
                Ok(None)
            }
            Some(Rendered::Skipped(_)) | None => Ok(None),
        }
    }

    async fn punish_for_rule(
        self: &Arc<Self>,
        context: &Context<'_>,
        subject: &Subject,
        chosen: &CreateInfractions,
    ) {
        let new = |action, reason, duration: Option<&str>, notify| Automatic {
            target: subject.person.clone(),
            action,
            reason,
            expires_at: duration.and_then(parse_duration).and_then(until),
            actor: context.actor(),
            delete_message_seconds: 0,
            is_notified: notify,
            // The rule has actions of its own.
            runs_actions: false,
            is_automod: true,
            threshold: None,
        };

        use InfractionAction::{Ban, Kick, Mute, Warn};
        let warn = chosen.warn.as_ref().map(|own| {
            let duration = own.duration.as_deref();
            new(Warn, &own.reason, duration, own.notify_target)
        });
        let mute = chosen
            .mute
            .as_ref()
            .map(|own| new(Mute, &own.reason, Some(&own.duration), own.notify_target));
        let kick = chosen
            .kick
            .as_ref()
            .map(|own| new(Kick, &own.reason, None, own.notify_target));
        let ban = chosen.ban.as_ref().map(|own| Automatic {
            delete_message_seconds: own.delete_message_seconds,
            ..new(Ban, &own.reason, own.duration.as_deref(), own.notify_target)
        });

        for punishment in [warn, mute, kick, ban].into_iter().flatten() {
            let action = punishment.action;
            if subject.person.member().is_none() && action != Ban {
                continue;
            }

            let punished = self.punish_automatically(context.settings, punishment);

            if let Err(failure) = punished.await {
                let place = Place {
                    command: Some(action.name()),
                    ..context.place(subject)
                };
                self.report(&failure, "Could not issue an automod infraction.", place);
            }
        }
    }
}

// Follows up on Discord's own AutoMod rules.

/// One of Discord's rules doing something about a message.
#[derive(Debug, Deserialize)]
pub struct Execution {
    pub guild_id: GuildId,
    pub rule_id: String,
    rule_trigger_type: i64,
    pub user_id: UserId,
    pub channel_id: Option<ChannelId>,
    /// None when Discord blocked the message.
    message_id: Option<MessageId>,
    alert_system_message_id: Option<MessageId>,
    #[serde(default, deserialize_with = "or_default")]
    content: String,
    matched_keyword: Option<String>,
    matched_content: Option<String>,
    action: Kind,
}

#[derive(Debug, Deserialize)]
struct Kind {
    #[serde(rename = "type")]
    kind: i64,
}

impl App {
    /// Does what a server wants done after one of Discord's rules.
    pub async fn follow_native_rule(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        execution: &Execution,
    ) -> Result<(), Failure> {
        let own = &settings.data.automod;
        let mut rules = own.native_rules.iter();
        let rule = rules.find(|rule| rule.rule_id == execution.rule_id);
        let Some(rule) = rule.filter(|rule| {
            own.enabled && rule.enabled && rule.execution_action == execution.action.kind
        }) else {
            return Ok(());
        };

        let guild_id = execution.guild_id;
        let user_id = execution.user_id;
        let cooldown = Duration::from_millis(u64::try_from(rule.cooldown_ms).unwrap_or_default());
        let key = (guild_id, rule.rule_id.clone(), user_id);
        if !self.automod.native.claim(key, cooldown) {
            return Ok(());
        }

        // They may have left by now. A ban, and whatever isn't about their membership, still runs.
        let person = match self.discord.member(guild_id, user_id).await? {
            Some(member) => Person::Member(member),
            None => {
                let user = self.discord.user(user_id).await?;
                Person::User(user.ok_or_else(|| Failure::Other("nobody has that ID".to_owned()))?)
            }
        };
        if person.user().bot {
            return Ok(());
        }

        let keyword = &execution.matched_keyword;
        let content = &execution.matched_content;
        let matched = content.as_ref().or(keyword.as_ref());
        let url = execution
            .message_id
            .zip(execution.channel_id)
            .map(|(id, channel)| message_url(guild_id, channel, id));
        let variables = object!({
            "automod_rule_id": rule.rule_id,
            "automod_rule_name": rule.name,
            "automod_trigger_types": "Native",
            "automod_matches": matched.map(|text| cut(text, 1_000)).unwrap_or_default(),
            "automod_native_trigger_type": execution.rule_trigger_type,
            "automod_native_alert_message_id": execution.alert_system_message_id,
            "automod_native_action": execution.action.kind,
            "automod_matched_keyword": keyword,
            "automod_matched_content": content,
            "automod_name": null,
            "message_id": execution.message_id,
            "message_channel_id": execution.channel_id,
            "message_content": cut(&execution.content, 1_000),
            "message_url": url,
            "message_attachment_count": null,
            "message_mention_count": null,
        });

        let context = Context {
            settings,
            rule_id: &rule.rule_id,
            rule_name: &rule.name,
            channel_id: execution.channel_id,
            message_id: execution.message_id,
            variables,
            operation: "Could not execute a native automod follow-up action.",
        };

        let steps = rule.actions.iter().map(Step::from);
        self.run_steps(&context, &mut Subject::known(person), steps)
            .await;

        Ok(())
    }
}
