//! Rules that check messages and names, and what they do about a match.

use std::collections::HashSet;

use repaint_responses::Object;
use repaint_text::parse_duration;
use serde_json::Value;

use crate::actions::{
    AUTOMOD_VARIABLES, ChangeRoles, Plain, REPEATED_ACTIONS, ReplyDelivery, SetRoles, at,
    check_targets, has_unique_actions, mute_duration, template,
};
use crate::dictionaries::dictionary_ids;
use crate::disguises::Disguises;
use crate::rules::{
    Issues, Rule, any_of, boolean, choices, id, ids, int, list, number, one_of, settings, switch,
    text, variants,
};
use crate::tiers::Limit;

/// The most triggers all of a server's rules can have together.
const MAX_TRIGGERS: usize = 100;

/// The most triggers that count messages over time, which cost memory for every member.
const MAX_COUNTING_TRIGGERS: usize = 8;

/// What settings call a rule or message.
pub(crate) fn identifier() -> Rule {
    text().trim().pattern(r"^[a-z0-9][a-z0-9_-]{0,63}$")
}

pub(crate) fn positive_duration() -> Rule {
    text()
        .trim()
        .at_least(1)
        .refine(is_positive_duration, "Provide a positive duration.")
}

fn is_positive_duration(value: &Value) -> bool {
    value
        .as_str()
        .and_then(parse_duration)
        .is_some_and(|duration| duration > 0.0)
}

fn reason() -> Rule {
    text().trim().at_least(1).at_most(1_024)
}

settings! {
    /// Who a rule checks, and where. An empty list of included ones includes everyone.
    pub struct Scope {
        /// Channels or categories.
        pub include_channels: Vec<String> = ids().or_empty(),
        pub exclude_channels: Vec<String> = ids().or_empty(),
        pub ..members: MemberScope,
    }

    /// Who a name rule checks. Names don't belong to a channel.
    pub struct MemberScope {
        /// Members with any of these are checked.
        pub include_roles: Vec<String> = ids().or_empty(),
        pub exclude_roles: Vec<String> = ids().or_empty(),
        pub include_users: Vec<String> = ids().or_empty(),
        pub exclude_users: Vec<String> = ids().or_empty(),
    }

    pub struct WordTrigger {
        pub word_dictionaries: Vec<String> = dictionary_ids().at_least(1),
        pub r#match: WordMatch = WordMatch::rule().default(WordMatch::Contains),
        pub case_sensitive: bool = switch(false),
        /// Whether text and words are compared in Unicode's NFKC form.
        pub normalize: bool = switch(true),
        pub ..disguises: Disguises,
    }

    pub struct RegexTrigger {
        /// At least one of their expressions must match.
        pub pattern_dictionaries: Vec<String> = dictionary_ids().at_least(1),
        pub case_sensitive: bool = switch(false),
        /// Whether text is put in Unicode's NFKC form first.
        pub normalize: bool = switch(true),
        pub ..disguises: Disguises,
    }

    pub struct LinkTrigger {
        /// Whether the listed domains are the only ones allowed, or the ones that aren't.
        pub mode: LinkMode = LinkMode::rule().default(LinkMode::Block),
        pub domain_dictionaries: Vec<String> = dictionary_ids().at_least(1),
        pub include_subdomains: bool = switch(true),
    }

    pub struct MentionTrigger {
        /// The most mentions one message can have.
        pub maximum: i64 = int().between(0, 100),
        pub count_roles: bool = switch(true),
        pub count_everyone: bool = switch(true),
        /// Whether mentioning the same user again counts again.
        pub count_duplicates: bool = switch(false),
    }

    pub struct MessageSpamTrigger {
        /// How many messages match.
        pub amount: i64 = int().between(2, 100),
        /// How far back they're counted, in milliseconds.
        pub within_ms: i64 = window(),
    }

    pub struct DuplicateSpamTrigger {
        /// How many identical messages match.
        pub amount: i64 = int().between(2, 100),
        pub within_ms: i64 = window(),
        pub case_sensitive: bool = switch(false),
    }

    pub struct AttachmentSpamTrigger {
        pub amount: i64 = int().positive().most(100.0),
        pub within_ms: i64 = window(),
    }

    pub struct CapsTrigger {
        /// The share of capital letters that matches.
        pub percentage: f64 = number().between(1, 100),
        /// How many letters a message needs before it's checked.
        pub minimum_characters: i64 = int().positive().most(10_000.0).default(10),
    }

    pub struct MessageLengthTrigger {
        /// The most Unicode characters a message can have.
        pub maximum: i64 = int().between(0, 100_000),
    }

    /// Limits a channel to some kinds of content.
    pub struct ContentTrigger {
        pub allow: Vec<ContentKind> = list(ContentKind::rule()).at_least(1),
    }

    /// A message that actions can send.
    pub struct AutomodMessage {
        pub id: String = identifier(),
        pub template: Object = template(),
    }

    /// Issues any of these, in this order.
    pub struct CreateInfractions {
        pub warn: Option<Warning> = Warning::rule().or_null(),
        pub mute: Option<Mute> = Mute::rule().or_null(),
        pub kick: Option<Kick> = Kick::rule().or_null(),
        pub ban: Option<Ban> = Ban::rule().or_null(),
    }
    check check_infractions;

    pub struct Warning {
        pub reason: String = reason(),
        /// When it expires, if it does.
        pub duration: Option<String> = positive_duration().or_null(),
        /// Whether the member is told. Null follows the server's setting.
        pub notify_target: Option<bool> = boolean().or_null(),
    }

    pub struct Mute {
        pub reason: String = reason(),
        pub duration: String = positive_duration()
            .refine(mute_duration, "Mute durations must be between 1 minute and 28 days."),
        pub notify_target: Option<bool> = boolean().or_null(),
    }

    pub struct Kick {
        pub reason: String = reason(),
        pub notify_target: Option<bool> = boolean().or_null(),
    }

    pub struct Ban {
        pub reason: String = reason(),
        /// When it ends, if it does.
        pub duration: Option<String> = positive_duration().or_null(),
        /// How much of their message history Discord deletes.
        pub delete_message_seconds: i64 = int().between(0, 604_800).default(0),
        pub notify_target: Option<bool> = boolean().or_null(),
    }

    pub struct SendMessage {
        /// Which of the server's automod messages is sent.
        pub message_id: String = identifier(),
    }

    pub struct PostMessage {
        pub message_id: String = identifier(),
        pub ..delivery: ReplyDelivery,
    }
    check check_post;

    /// What Repaint does after one of Discord's own AutoMod rules.
    pub struct NativeRule {
        pub rule_id: String = id(),
        /// Kept for logs and messages.
        pub name: String = name(),
        pub enabled: bool = switch(true),
        /// Which of the rule's Discord actions starts this, so it doesn't run once for each.
        pub execution_action: i64 = any_of((1..=4).map(|kind| one_of([kind])).collect())
            .default(1),
        /// The shortest time between two runs for one member.
        pub cooldown_ms: i64 = int().between(0, 86_400_000).default(1_000),
        pub actions: Vec<FollowUpAction> = list(FollowUpAction::rule())
            .at_least(1)
            .at_most(10)
            .refine(has_unique_actions, REPEATED_ACTIONS),
    }

    pub struct AutomodRule {
        pub id: String = identifier(),
        pub name: String = name(),
        pub enabled: bool = switch(true),
        pub priority: i64 = int().default(0),
        /// Whether one trigger is enough, or all must match.
        pub r#match: TriggerMatch = TriggerMatch::rule().default(TriggerMatch::Any),
        /// Whether a match keeps lower rules from being checked.
        pub stop_processing: bool = switch(true),
        pub affects_webhooks: bool = switch(false),
        pub affects_administrators: bool = switch(false),
        /// The shortest time between two matches by one member.
        pub cooldown_ms: i64 = int().between(0, 86_400_000).default(0),
        pub scope: Scope = Scope::rule().filled(),
        pub triggers: Vec<Trigger> = list(Trigger::rule()).at_least(1).at_most(10),
        pub actions: Vec<Action> = list(Action::rule())
            .at_least(1)
            .at_most(10)
            .refine(has_unique_actions, REPEATED_ACTIONS),
    }

    /// Checks members' names when they join or change them.
    pub struct NameRule {
        pub id: String = identifier(),
        pub name: String = name(),
        pub enabled: bool = switch(true),
        pub priority: i64 = int().default(0),
        pub r#match: TriggerMatch = TriggerMatch::rule().default(TriggerMatch::Any),
        pub stop_processing: bool = switch(true),
        pub affects_administrators: bool = switch(false),
        pub scope: MemberScope = MemberScope::rule().filled(),
        pub triggers: Vec<NameTrigger> = list(NameTrigger::rule()).at_least(1).at_most(10),
        pub actions: Vec<NameAction> = list(NameAction::rule())
            .at_least(1)
            .at_most(10)
            .refine(has_unique_actions, "Only Alert actions can be added more than once."),
    }

    pub struct Automod {
        pub enabled: bool = switch(true),
        pub messages: Vec<AutomodMessage> = up_to(AutomodMessage::rule(), Limit::AutomodMessages),
        pub rules: Vec<AutomodRule> = up_to(AutomodRule::rule(), Limit::AutomodRules),
        pub native_rules: Vec<NativeRule> = list(NativeRule::rule()).at_most(50).or_empty(),
        pub name_rules: Vec<NameRule> = up_to(NameRule::rule(), Limit::AutomodNameRules),
        /// Whether symbols that sort a name to the top of the member list are removed.
        pub dehoist_names: bool = switch(false),
        pub dehoist_exempt_roles: Vec<String> = ids().at_most(25).or_empty(),
    }
    check check_automod;
}

fn name() -> Rule {
    text().trim().at_least(1).at_most(100)
}

fn window() -> Rule {
    int().positive().most(3_600_000.0)
}

/// A list a plan limits.
pub(crate) fn up_to(item: Rule, limit: Limit) -> Rule {
    list(item).at_most(limit.ceiling() as usize).or_empty()
}

choices! {
    pub enum WordMatch {
        Contains,
        Exact,
        WholeWord,
    }

    pub enum LinkMode {
        Allow,
        Block,
    }

    pub enum ContentKind {
        Text,
        Links,
        Attachments,
        Embeds,
    }

    pub enum TriggerMatch {
        Any,
        All,
    }
}

variants! {
    pub enum Trigger {
        Words(WordTrigger),
        Regex(RegexTrigger),
        Links(LinkTrigger),
        Mentions(MentionTrigger),
        MessageSpam(MessageSpamTrigger),
        DuplicateSpam(DuplicateSpamTrigger),
        AttachmentSpam(AttachmentSpamTrigger),
        Caps(CapsTrigger),
        MessageLength(MessageLengthTrigger),
        Content(ContentTrigger),
    }

    pub enum NameTrigger {
        Words(WordTrigger),
        Regex(RegexTrigger),
    }

    pub enum Action {
        /// Deletes the message.
        Delete(Plain),
        CreateMessage(PostMessage),
        /// Posts a message where automod is logged.
        Alert(SendMessage),
        DirectMessage(SendMessage),
        CreateInfractions(CreateInfractions),
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
    }

    /// Discord blocked the message, so there's none to delete.
    pub enum FollowUpAction {
        CreateMessage(PostMessage),
        Alert(SendMessage),
        DirectMessage(SendMessage),
        CreateInfractions(CreateInfractions),
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
    }

    pub enum NameAction {
        /// Replaces the name with a neutral one.
        Rename(Plain),
        DirectMessage(SendMessage),
        Alert(SendMessage),
        CreateInfractions(CreateInfractions),
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
    }
}

fn check_infractions(action: &CreateInfractions, issues: &mut Issues) {
    check_infraction_choice(
        [
            action.warn.is_some(),
            action.mute.is_some(),
            action.kick.is_some(),
            action.ban.is_some(),
        ],
        issues,
    );
}

/// Checks which of a warning, mute, kick and ban an action issues.
pub(crate) fn check_infraction_choice(chosen: [bool; 4], issues: &mut Issues) {
    if chosen == [false; 4] {
        issues.add(at![], "Enable at least one infraction.");
    }
    let [_, _, kick, ban] = chosen;
    if kick && ban {
        issues.add(at!["ban"], "Kick and Ban cannot both be enabled.");
    }
}

fn check_post(action: &PostMessage, issues: &mut Issues) {
    let delivery = &action.delivery;
    check_targets(
        &delivery.channel_id,
        delivery.reference_id.as_deref(),
        &AUTOMOD_VARIABLES,
        &[],
        issues,
    );
}

macro_rules! sends_messages {
    ($($action:ident),*) => {$(
        impl $action {
            /// The automod message the action sends, if it sends one.
            pub fn message_id(&self) -> Option<&str> {
                match self {
                    Self::Alert(message) | Self::DirectMessage(message) => {
                        Some(&message.message_id)
                    }
                    _ => self.posted_id(),
                }
            }
        }
    )*};
}
sends_messages!(Action, FollowUpAction, NameAction);

impl Action {
    fn posted_id(&self) -> Option<&str> {
        match self {
            Self::CreateMessage(message) => Some(&message.message_id),
            _ => None,
        }
    }
}

impl FollowUpAction {
    fn posted_id(&self) -> Option<&str> {
        match self {
            Self::CreateMessage(message) => Some(&message.message_id),
            _ => None,
        }
    }
}

impl NameAction {
    /// There's no channel to post in.
    fn posted_id(&self) -> Option<&str> {
        None
    }
}

impl Trigger {
    /// Whether it counts messages over time.
    pub fn is_counting(&self) -> bool {
        matches!(
            self,
            Self::MessageSpam(_) | Self::DuplicateSpam(_) | Self::AttachmentSpam(_)
        )
    }
}

fn check_automod(automod: &Automod, issues: &mut Issues) {
    let mut message_ids = HashSet::new();
    for (index, message) in automod.messages.iter().enumerate() {
        if !message_ids.insert(message.id.as_str()) {
            issues.add(
                at!["messages", index, "id"],
                format!("Duplicate automod message ID \"{}\".", message.id),
            );
        }
    }

    let check_messages = |issues: &mut Issues, list: &str, index: usize, ids: Vec<Option<&str>>| {
        for (action_index, id) in ids.into_iter().enumerate() {
            if let Some(id) = id
                && !message_ids.contains(id)
            {
                issues.add(
                    at![list, index, "actions", action_index, "message_id"],
                    format!("Unknown automod message ID \"{id}\"."),
                );
            }
        }
    };

    let mut rule_ids = HashSet::new();
    let mut check_id = |issues: &mut Issues, list: &str, index: usize, id: &str| {
        if !rule_ids.insert(id.to_owned()) {
            issues.add(
                at![list, index, "id"],
                format!("Duplicate automod rule ID \"{id}\"."),
            );
        }
    };
    for (index, rule) in automod.rules.iter().enumerate() {
        check_id(issues, "rules", index, &rule.id);
        let ids = rule.actions.iter().map(Action::message_id).collect();
        check_messages(issues, "rules", index, ids);
    }
    for (index, rule) in automod.name_rules.iter().enumerate() {
        check_id(issues, "name_rules", index, &rule.id);
        let ids = rule.actions.iter().map(NameAction::message_id).collect();
        check_messages(issues, "name_rules", index, ids);
    }

    let mut native_ids = HashSet::new();
    for (index, rule) in automod.native_rules.iter().enumerate() {
        if !native_ids.insert(&rule.rule_id) {
            issues.add(
                at!["native_rules", index, "rule_id"],
                "Each Discord rule may only have one mapping.",
            );
        }
        let ids = rule
            .actions
            .iter()
            .map(FollowUpAction::message_id)
            .collect();
        check_messages(issues, "native_rules", index, ids);
    }

    let triggers = automod.rules.iter().flat_map(|rule| &rule.triggers);
    let counting = triggers
        .clone()
        .filter(|trigger| trigger.is_counting())
        .count();
    let name_triggers = automod.name_rules.iter().map(|rule| rule.triggers.len());
    if triggers.count() + name_triggers.sum::<usize>() > MAX_TRIGGERS {
        issues.add(
            at!["rules"],
            format!("Automod may contain at most {MAX_TRIGGERS} triggers."),
        );
    }
    if counting > MAX_COUNTING_TRIGGERS {
        issues.add(
            at!["rules"],
            format!("Automod may contain at most {MAX_COUNTING_TRIGGERS} stateful spam triggers."),
        );
    }
}
