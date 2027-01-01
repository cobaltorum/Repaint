//! What moderators work with: punishments and thresholds, ban requests, reports, quick actions,
//! lockdowns, slowmode and join protection.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

use repaint_responses::{Object, VariableGroup, Variables};
use repaint_text::{is_permanent, parse_duration};
use serde_json::{Value, json};

use crate::{
    actions::{
        ChangeRoles, Delivery, INFRACTION_VARIABLES, REPEATED_ACTIONS, SetRoles, at, check_targets,
        check_template, has_unique_actions, mute_duration, or_empty, shared_group, template,
        variable,
    },
    automod::{Ban, Kick, Mute, Warning, check_infraction_choice, identifier},
    dictionaries::{Disguises, dictionary_ids},
    guild::{Reminder, Webhook},
    rules::{
        Issues, PathPart, Rule, Settings, any_of, choices, id, ids, int, list, one_of, settings,
        switch, text, variant, variants,
    },
};

/// The furthest date JavaScript can hold, in milliseconds since 1970.
const LAST_DATE: f64 = 8_640_000_000_000_000.0;

choices! {
    pub enum InfractionKind {
        Warn,
        Mute,
        Kick,
        Ban,
        Unmute,
        Unban,
    }

    /// Changes to an infraction its member can be told about.
    pub enum ManagementNotification {
        ReasonUpdate,
        ExpirationUpdate,
        Deletion,
    }
}

settings! {
    pub struct Infractions {
        /// Whether punishments given in Discord itself are recorded.
        pub track_native_punishments: bool = switch(true),

        /// Whether messages purged with a punishment are added to its evidence as a transcript.
        pub purge_evidence: bool = switch(true),

        pub enforce_reason_on: Vec<InfractionKind> = every_kind(),
        pub notify_target_on: Vec<InfractionKind> = every_kind(),
        pub notify_target_on_management: Vec<ManagementNotification> =
            list(ManagementNotification::rule()).default(ManagementNotification::ALL),

        /// How many infractions a page of a list shows.
        pub list_page_size: i64 = int().between(1, 10).default(5),

        /// Roles whose members can't be punished.
        pub immune_roles: ImmuneRoles = ImmuneRoles::rule().filled(),

        /// Roles whose members can delete evidence, besides members with Manage Server. Anyone
        /// who can punish can add evidence.
        pub evidence_manager_roles: Vec<String> = ids().at_most(100).or_empty(),

        /// How many of the author's messages are kept when one is added as evidence from its
        /// menu, up to and including that one.
        pub message_evidence_count: i64 = int().between(1, 25).default(5),

        /// Posting evidence files again in a channel of the server's own.
        pub media_evidence: MediaEvidence = MediaEvidence::rule().filled(),

        pub defaults: Expirations = Expirations::rule().filled(),

        /// What else happens after a punishment automod didn't give.
        pub actions: InfractionActions = InfractionActions::rule().filled(),

        pub thresholds: Vec<Threshold> = list(Threshold::rule()).or_empty(),
    }
    check check_thresholds;

    pub struct ImmuneRoles {
        /// Immune to every punishment.
        pub global: Vec<String> = immune_roles(),
        pub warn: Vec<String> = immune_roles(),
        pub mute: Vec<String> = immune_roles(),
        pub kick: Vec<String> = immune_roles(),
        pub ban: Vec<String> = immune_roles(),
    }

    pub struct MediaEvidence {
        /// Turning it on takes accepting the warning.
        pub enabled: bool = switch(false),
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),
        /// Whether the files of the message a moderator replies to are saved too. Flags override
        /// it for one command.
        pub save_replied_files: bool = switch(true),
        /// Whether deleting evidence, or its infraction, deletes its files.
        pub delete_stored_files: bool = switch(true),
        /// Whether deleting a message in the evidence channel deletes its evidence. Anyone who
        /// can delete messages there can then delete evidence.
        pub delete_with_message: bool = switch(false),
        /// Whether files are posted as spoilers.
        pub spoiler: bool = switch(true),
        /// Who accepted the warning. Repaint records it, whatever the dashboard sends.
        pub acceptance: Option<Acceptance> = Acceptance::rule().or_null(),
    }

    pub struct Acceptance {
        /// The version of the warning they were shown.
        pub version: i64 = int().least(1.0),
        pub user_id: String = text(),
        /// In milliseconds since 1970.
        pub accepted_at: i64 = int().least(0.0),
    }

    /// How long punishments last when a moderator doesn't say.
    pub struct Expirations {
        pub warning_expiration: Option<String> = expiration().or_null(),
        pub mute_expiration: Option<String> = expiration()
            .refine(
                |value| !value.as_str().is_some_and(is_permanent) && mute_duration(value),
                "Mute durations must be between 1 minute and 28 days.",
            )
            .or_null(),
        pub ban_expiration: Option<String> = expiration().or_null(),
    }

    pub struct CreateMessage {
        pub template: Object = template().default(json!({
            "content": "${target_mention} received ${infraction_action}. Case `${infraction_id}`.",
            "allowed_mentions": { "parse": [] },
        })),
        pub ..delivery: Delivery,
    }

    /// What happens after each punishment, in order. After a kick, ban or unban the member isn't
    /// here, so only messages can be sent.
    #[allow(non_snake_case)]
    pub struct InfractionActions {
        pub Warn: Vec<InfractionAction> = actions_with_roles(),
        pub Mute: Vec<InfractionAction> = actions_with_roles(),
        pub Kick: Vec<MessageAction> = messages(),
        pub Ban: Vec<MessageAction> = messages(),
        pub Unmute: Vec<InfractionAction> = actions_with_roles(),
        pub Unban: Vec<MessageAction> = messages(),
    }
    check check_actions;
}

variants! {
    pub enum InfractionAction {
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
        CreateMessage(CreateMessage),
    }
}

variants! {
    /// An action that works without the member being here.
    pub enum MessageAction {
        CreateMessage(CreateMessage),
    }
}

fn every_kind() -> Rule {
    list(InfractionKind::rule()).default(InfractionKind::ALL)
}

fn immune_roles() -> Rule {
    ids().at_most(25).or_empty()
}

fn actions_with_roles() -> Rule {
    list(InfractionAction::rule())
        .at_most(10)
        .refine(has_unique_actions, REPEATED_ACTIONS)
        .or_empty()
}

fn messages() -> Rule {
    list(variant::<CreateMessage>("CreateMessage", Vec::new()))
        .at_most(10)
        .or_empty()
}

/// A duration that ends, or a word for one that doesn't.
fn expiration() -> Rule {
    text()
        .trim()
        .at_least(1)
        .or("The duration cannot be empty.")
        .refine(
            |value| value.as_str().is_some_and(is_permanent) || ends(value),
            "Provide a positive duration or a permanent expiration.",
        )
}

/// Whether a duration ends on a date JavaScript can hold. A fixed date stands in for today, since
/// it makes no difference to durations anyone means.
pub(crate) fn ends(value: &Value) -> bool {
    const TODAY: f64 = 1_798_675_200_000.0;
    value
        .as_str()
        .and_then(parse_duration)
        .is_some_and(|duration| duration > 0.0 && TODAY + duration <= LAST_DATE)
}

/// Checks a message an action posts.
pub(crate) fn check_message(
    template: &Object,
    delivery: &Delivery,
    variables: &Variables,
    path: &[PathPart],
    issues: &mut Issues,
) {
    check_targets(
        &delivery.channel_id,
        delivery.reference_id.as_deref(),
        variables,
        path,
        issues,
    );
    check_template(template, variables, path, issues);
}

fn check_about_infraction(message: &CreateMessage, path: &[PathPart], issues: &mut Issues) {
    check_message(
        &message.template,
        &message.delivery,
        &INFRACTION_VARIABLES,
        path,
        issues,
    );
}

fn check_actions(actions: &InfractionActions, issues: &mut Issues) {
    let with_roles = |name, actions: &[InfractionAction], issues: &mut Issues| {
        for (index, action) in actions.iter().enumerate() {
            if let InfractionAction::CreateMessage(message) = action {
                check_about_infraction(message, &at![name, index], issues);
            }
        }
    };

    let messages = |name, actions: &[MessageAction], issues: &mut Issues| {
        for (index, MessageAction::CreateMessage(message)) in actions.iter().enumerate() {
            check_about_infraction(message, &at![name, index], issues);
        }
    };

    with_roles("Warn", &actions.Warn, issues);
    with_roles("Mute", &actions.Mute, issues);
    messages("Kick", &actions.Kick, issues);
    messages("Ban", &actions.Ban, issues);
    with_roles("Unmute", &actions.Unmute, issues);
    messages("Unban", &actions.Unban, issues);
}

fn check_thresholds(infractions: &Infractions, issues: &mut Issues) {
    let mut ids = HashSet::new();
    let mut counted = HashSet::new();
    for (index, threshold) in infractions.thresholds.iter().enumerate() {
        if !ids.insert(&threshold.id) {
            issues.add(
                at!["thresholds", index, "id"],
                "Another threshold has the same ID.",
            );
        }

        let counts = (
            threshold.action,
            threshold.r#type,
            threshold.count,
            threshold.time_window,
        );

        if !counted.insert(counts) {
            issues.add(
                at!["thresholds", index],
                "A threshold with the same action, type, count, and window already exists.",
            );
        }
    }
}

// What happens when a member collects enough infractions.

/// The most actions one threshold can run.
pub const MAX_THRESHOLD_ACTIONS: usize = 10;

/// What a threshold's messages can say: the infraction that reached it, its member, Repaint as
/// the one who acted, and the threshold.
pub static THRESHOLD_VARIABLES: LazyLock<Variables> = LazyLock::new(|| {
    let (window, definition) = variable(
        "threshold_window",
        "The time the infractions must fall within, or nothing without a limit.",
        "7 days",
    );
    let threshold = VariableGroup::from_iter([
        variable(
            "threshold_count",
            "How many infractions the threshold needs.",
            3,
        ),
        (window, or_empty(&definition)),
        variable(
            "threshold_action",
            "The kind of infraction the threshold counts.",
            "Warn",
        ),
        variable(
            "threshold_type",
            "Whether the threshold counts moderators' or automatic infractions.",
            "Manual",
        ),
    ]);

    let shared = ["common", "executor_member", "target_member", "infraction"];
    let mut groups: Vec<_> = shared.map(|name| shared_group(name).clone()).into();
    groups.push(Arc::new(threshold));

    Variables::new(groups)
});

choices! {
    /// The infractions a threshold can count.
    pub enum CountedKind {
        Warn,
        Mute,
        Kick,
        Ban,
    }

    pub enum CountedSource {
        /// Given by moderators.
        Manual,
        /// Given by Repaint.
        Automatic,
    }
}

settings! {
    pub struct Threshold {
        /// Stays the same when the threshold changes, so it doesn't run again for a member.
        pub id: String = identifier(),
        pub action: CountedKind = CountedKind::rule(),
        pub r#type: CountedSource = CountedSource::rule().default(CountedSource::Manual),
        /// How many infractions reach it.
        pub count: i64 = int().positive(),
        /// How close together they must be, in milliseconds.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub time_window: Option<i64> = int().positive().optional(),
        pub actions: Vec<ThresholdAction> = list(ThresholdAction::rule())
            .at_least(1)
            .or("Add at least one action.")
            .at_most(MAX_THRESHOLD_ACTIONS)
            .refine(
                has_unique_actions,
                "Only Create Message actions can be added more than once.",
            )
            .refine(
                has_one_direct_message,
                "Only one Direct Message action can be added.",
            ),
        /// Whether every infraction past it runs the actions again.
        pub repeat_punishment: bool = switch(false),
    }
    check check_messages;

    /// Issues any of these, in this order.
    pub struct ThresholdInfractions {
        pub warn: Option<ThresholdWarning> = ThresholdWarning::rule().or_null(),
        pub mute: Option<ThresholdMute> = ThresholdMute::rule().or_null(),
        pub kick: Option<ThresholdKick> = ThresholdKick::rule().or_null(),
        pub ban: Option<ThresholdBan> = ThresholdBan::rule().or_null(),
    }
    check check_infractions;

    pub struct ThresholdWarning {
        pub ..warning: Warning,
        /// Whether what's set to happen after this punishment happens too.
        pub run_actions: bool = switch(true),
    }

    pub struct ThresholdMute {
        pub ..mute: Mute,
        pub run_actions: bool = switch(true),
    }

    pub struct ThresholdKick {
        pub ..kick: Kick,
        pub run_actions: bool = switch(true),
    }

    pub struct ThresholdBan {
        pub ..ban: Ban,
        pub run_actions: bool = switch(true),
    }

    pub struct PostMessage {
        pub template: Object = threshold_template(),
        pub ..delivery: Delivery,
    }

    pub struct DirectMessage {
        pub template: Object = threshold_template(),
    }
}

variants! {
    pub enum ThresholdAction {
        CreateInfractions(ThresholdInfractions),
        AddRoles(ChangeRoles),
        RemoveRoles(ChangeRoles),
        SetRoles(SetRoles),
        CreateMessage(PostMessage),
        DirectMessage(DirectMessage),
    }
}

fn threshold_template() -> Rule {
    template().default(json!({
        "content": "${target_mention} (`${target_id}`) reached ${threshold_count} ${threshold_action} infractions.",
        "allowed_mentions": { "parse": [] },
    }))
}

fn has_one_direct_message(actions: &Value) -> bool {
    let actions = actions.as_array().into_iter().flatten();
    actions
        .filter(|action| action["type"] == "DirectMessage")
        .count()
        <= 1
}

fn check_infractions(action: &ThresholdInfractions, issues: &mut Issues) {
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

fn check_messages(threshold: &Threshold, issues: &mut Issues) {
    for (index, action) in threshold.actions.iter().enumerate() {
        let path = at!["actions", index];
        match action {
            ThresholdAction::CreateMessage(PostMessage { template, delivery }) => {
                check_message(template, delivery, &THRESHOLD_VARIABLES, &path, issues);
            }
            ThresholdAction::DirectMessage(DirectMessage { template }) => {
                check_template(template, &THRESHOLD_VARIABLES, &path, issues);
            }
            _ => {}
        }
    }
}

// Members asking moderators to ban someone.

settings! {
    pub struct BanRequests {
        pub enabled: bool = switch(false),

        /// Where requests are reviewed.
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),

        /// Whether the member is timed out while a request about them waits.
        pub automatically_timeout: bool = switch(false),

        pub enforce_submission_reason: bool = switch(true),
        pub enforce_deny_reason: bool = switch(true),

        /// Whether the member is told before an accepted request bans them.
        pub notify_target: bool = switch(true),

        /// Whether the requester is told how it went.
        pub notify_requester: bool = switch(true),

        /// Roles whose members can't be requested.
        pub immune_roles: Vec<String> = list(text()).or_empty(),

        /// Who a new request pings: role IDs, `here` and `everyone`.
        pub notify_roles: Vec<String> = list(text()).or_empty(),

        /// The only roles whose members can review. Discord permissions don't let anyone.
        pub reviewer_roles: Vec<String> = ids().or_empty(),

        /// Whether reviewing also takes what banning someone yourself would: the command, such
        /// as /ban, and its Discord permission.
        pub require_discord_permissions: bool = switch(false),

        /// Whether a reviewed request's message is deleted instead of updated.
        pub delete_submission_on_review: bool = switch(false),

        /// How much message history an accepted request deletes.
        pub delete_message_seconds: Option<i64> = int().between(0, 604_800).or_null(),

        pub reminder: Reminder = Reminder::rule().filled(),
    }
}

// Members reporting messages to moderators.

/// How long a block that ends can last, in milliseconds.
pub const MIN_BLOCK: i64 = 60_000;
pub const MAX_BLOCK: i64 = 365 * 86_400_000;

settings! {
    pub struct MessageReports {
        pub enabled: bool = switch(false),

        /// Where reports are reviewed.
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),

        /// Whether reporters have to give a reason, in a form.
        pub enforce_report_reason: bool = switch(true),
        pub reason_modal: ReasonForm = ReasonForm::rule().filled(),

        /// The reason used when reporters don't have to give one.
        pub default_reason: Option<String> = text().trim().at_least(1).at_most(1_024).or_null(),

        /// Whether the message's author must still be a member.
        pub enforce_member_in_guild: bool = switch(true),

        /// Whether a reviewed report's message is deleted instead of updated.
        pub delete_submission_on_review: bool = switch(false),

        /// How long until a report nobody touched is disregarded.
        pub auto_disregard_after: Option<String> = text()
            .trim()
            .at_least(1)
            .or("The duration cannot be empty.")
            .refine(ends, "Provide a positive duration.")
            .or_null(),

        /// What Repaint does with reports by itself.
        pub automation: Automation = Automation::rule().filled(),

        /// Roles whose members can't be reported.
        pub immune_roles: Vec<String> = ids().or_empty(),

        /// Who a new report pings: role IDs, `here` and `everyone`.
        pub notify_roles: Vec<String> =
            list(any_of(vec![one_of(["here", "everyone"]), id()])).or_empty(),

        /// The only roles whose members can review. Discord permissions don't let anyone.
        pub reviewer_roles: Vec<String> = ids().or_empty(),

        /// Whether acting on a report also takes what doing it yourself would: the command, such
        /// as /ban, and its Discord permission.
        pub require_discord_permissions: bool = switch(false),

        /// Members who can't report.
        pub blacklisted_users: Vec<ReportBlock> = list(report_block()).or_empty(),

        pub reminder: Reminder = Reminder::rule().filled(),
    }

    /// The form that asks reporters for a reason.
    pub struct ReasonForm {
        pub title: String = text().trim().at_least(1).at_most(45).default("Report Message"),
        pub label: String = text().trim().at_least(1).at_most(45).default("Reason"),
        pub placeholder: Option<String> = text().trim().at_least(1).at_most(100).or_null(),
    }

    pub struct Automation {
        /// What happens to a waiting report when its message is deleted.
        pub on_message_deleted: DeletionOutcomes = DeletionOutcomes::rule().filled(),
        /// Whether resolving a report deletes its message.
        pub delete_message_on_resolve: bool = switch(false),
    }

    /// By who deleted it. Nothing happens when Repaint can't tell.
    pub struct DeletionOutcomes {
        /// Repaint by itself: automod or custom commands.
        pub repaint: DeletionOutcome = outcome(),
        /// A moderator through Repaint, including from the report.
        pub reviewer: DeletionOutcome = outcome(),
        /// A moderator in Discord.
        pub moderator: DeletionOutcome = outcome(),
        /// Another bot.
        pub bot: DeletionOutcome = outcome(),
        /// A ban that deleted messages.
        pub ban: DeletionOutcome = outcome(),
        /// The author, or a bot deleting one message: Discord logs neither.
        pub author: DeletionOutcome = outcome(),
    }

    /// A member who can't report.
    pub struct ReportBlock {
        pub user_id: String = id(),
        /// When it ends, in seconds since 1970. Without it, it lasts until it's lifted.
        pub until: Option<i64> = int().positive().or_null(),
    }
}

choices! {
    pub enum DeletionOutcome {
        Nothing = "none",
        Resolve = "resolve",
        Disregard = "disregard",
    }
}

fn outcome() -> Rule {
    DeletionOutcome::rule().default(DeletionOutcome::Nothing)
}

/// Older settings listed only the member's ID, which is a block without an end.
fn report_block() -> Rule {
    let only_id = id().then(|user_id: Value, _| Some(json!({ "user_id": user_id, "until": null })));
    any_of(vec![only_id, ReportBlock::rule()])
}

impl ReportBlock {
    /// Whether it still applies at a time, in milliseconds since 1970.
    pub fn is_active(&self, now: i64) -> bool {
        self.until
            .is_none_or(|until| until.saturating_mul(1_000) > now)
    }
}

impl MessageReports {
    /// What keeps a member from reporting now. The longest block counts when they have several.
    pub fn block_of(&self, user_id: &str, now: i64) -> Option<&ReportBlock> {
        self.blacklisted_users
            .iter()
            .filter(|block| block.user_id == user_id && block.is_active(now))
            .max_by_key(|block| block.until.unwrap_or(i64::MAX))
    }

    /// Replaces a member's blocks, or lifts them when there's no new one. Blocks that ended are
    /// dropped too, since nothing else removes them.
    pub fn set_block(&mut self, user_id: &str, block: Option<ReportBlock>, now: i64) {
        self.blacklisted_users
            .retain(|block| block.user_id != user_id && block.is_active(now));
        self.blacklisted_users.extend(block);
    }
}

// Muting and purging by reacting to a message.

settings! {
    pub struct QuickActions {
        /// How many of each kind one member can set up.
        pub max_actions_per_user: i64 = int().positive().most(100.0).default(10),
        pub mutes: QuickMutes = QuickMutes::rule().filled(),
        pub purges: QuickPurges = QuickPurges::rule().filled(),
    }

    pub struct QuickMutes {
        pub enabled: bool = switch(false),
        /// The most messages a quick mute can purge.
        pub purge_limit: i64 = int().between(0, 500).default(100),
        /// Whether the purge's transcript is added to the mute's evidence.
        pub purge_evidence: bool = switch(true),
        pub ..access: QuickActionAccess,
    }

    pub struct QuickPurges {
        pub enabled: bool = switch(false),
        /// The most messages one can purge.
        pub maximum: i64 = int().positive().most(500.0).default(100),
        pub ..access: QuickActionAccess,
    }

    pub struct QuickActionAccess {
        /// Roles whose members can set up and use them.
        pub allowed_roles: Vec<String> = ids().or_empty(),

        /// Where they work.
        pub channel_scopes: Vec<ChannelScope> = list(ChannelScope::rule())
            .check(check_scopes)
            .or_empty(),

        /// Whether using one also takes its Discord permission: Timeout Members for mutes, and
        /// Manage Messages in the channel for purges.
        pub require_discord_permissions: bool = switch(false),
    }

    pub struct ChannelScope {
        /// A channel, thread or category.
        pub channel_id: String = id(),
        pub r#type: ScopeKind = ScopeKind::rule(),
    }
}

choices! {
    pub enum ScopeKind {
        Include,
        Exclude,
    }
}

fn check_scopes(scopes: &Value, issues: &mut Issues) {
    let mut seen = HashSet::new();
    for (index, scope) in scopes.as_array().into_iter().flatten().enumerate() {
        if !seen.insert(&scope["channel_id"]) {
            issues.add(
                at![index, "channel_id"],
                "A channel may only appear in one quick-action scope.",
            );
        }
    }
}

// Channel locks and server lockdowns.

settings! {
    pub struct Lockdown {
        /// What each locked role can't do.
        pub denied_permissions: Vec<LockPermission> = list(LockPermission::rule())
            .at_least(1)
            .or("Choose at least one permission to deny.")
            .default([
                LockPermission::SendMessages,
                LockPermission::SendMessagesInThreads,
                LockPermission::CreatePublicThreads,
                LockPermission::CreatePrivateThreads,
                LockPermission::AddReactions,
            ]),

        /// With none, only @everyone is locked.
        pub locked_roles: Vec<String> = ids().at_most(25).or_empty(),

        /// The channels a lockdown locks.
        pub lockdown_channels: Vec<String> = ids().at_most(250).or_empty(),

        pub enforce_reason: bool = switch(false),
    }
}

choices! {
    /// A channel permission a lock can take, by Discord's name for it.
    pub enum LockPermission {
        SendMessages,
        SendMessagesInThreads,
        CreatePublicThreads,
        CreatePrivateThreads,
        AddReactions,
        AttachFiles,
        EmbedLinks,
        UseExternalEmojis,
        UseExternalStickers,
        SendVoiceMessages,
        SendPolls,
        UseApplicationCommands,
        Connect,
        Speak,
        Stream,
        ViewChannel,
    }
}

// Slowmode that Repaint raises by itself when channels get busy.

/// The most channels one server can have watched.
pub const MAX_SLOWMODE_CHANNELS: usize = 100;

settings! {
    pub struct AdaptiveSlowmode {
        pub groups: Vec<SlowmodeGroup> = list(SlowmodeGroup::rule()).at_most(25).or_empty(),

        /// How long a channel must stay calm before each step down, in milliseconds.
        pub calm_period_ms: i64 = int().between(30_000, 1_800_000).default(120_000),
    }
    check check_groups;

    pub struct GroupChannels {
        /// Tells groups apart.
        pub name: String = text().trim().at_least(1).at_most(64),
        pub channels: Vec<String> = ids().at_least(1).at_most(MAX_SLOWMODE_CHANNELS),
    }

    pub struct AutomaticSlowmode {
        pub ..group: GroupChannels,
        /// The highest slowmode Repaint sets.
        pub maximum_slowmode_ms: i64 = slowmode().default(30_000),
        pub sensitivity: Sensitivity = Sensitivity::rule().default(Sensitivity::Normal),
        /// The fewest messages in 10 seconds that count as busy, however quiet the channel is.
        pub minimum_messages: i64 = int().between(3, 1_000).default(15),
    }

    pub struct ThresholdSlowmode {
        pub ..group: GroupChannels,
        /// When several match, the highest slowmode wins.
        pub triggers: Vec<SlowmodeTrigger> = list(SlowmodeTrigger::rule().refine_at(
            |trigger| trigger["authors"].as_f64() <= trigger["messages"].as_f64(),
            at!["authors"],
            "A rule can't need more people than messages.",
        ))
        .at_least(1)
        .at_most(10),
    }

    pub struct SlowmodeTrigger {
        pub messages: i64 = int().between(2, 10_000),
        /// How many different people they must come from. Only the latest 32 messages are looked
        /// at, so it can't be more than that.
        pub authors: i64 = int().between(1, 32).default(3),
        /// How far back messages are counted.
        pub window_ms: i64 = int()
            .between(1_000, 60_000)
            .refine(is_whole_seconds, "The window is counted in whole seconds.")
            .default(10_000),
        pub slowmode_ms: i64 = slowmode(),
    }
}

variants! {
    pub enum SlowmodeGroup {
        /// Compares each channel to its own normal pace.
        Automatic(AutomaticSlowmode),
        /// Follows the server's own rules.
        Thresholds(ThresholdSlowmode),
    }
}

choices! {
    /// How far above its normal pace a channel must go: 4 times, 3 times or twice.
    pub enum Sensitivity {
        Low,
        Normal,
        High,
    }
}

/// A slowmode Discord accepts.
fn slowmode() -> Rule {
    int()
        .between(1_000, 21_600_000)
        .refine(is_whole_seconds, "Slowmode is set in whole seconds.")
}

fn is_whole_seconds(value: &serde_json::Value) -> bool {
    value.as_f64().is_some_and(|value| value % 1_000.0 == 0.0)
}

impl SlowmodeGroup {
    pub fn channels(&self) -> &GroupChannels {
        match self {
            Self::Automatic(group) => &group.group,
            Self::Thresholds(group) => &group.group,
        }
    }
}

fn check_groups(settings: &AdaptiveSlowmode, issues: &mut Issues) {
    let mut seen = HashSet::new();
    for (index, group) in settings.groups.iter().enumerate() {
        for channel_id in &group.channels().channels {
            if !seen.insert(channel_id) {
                issues.add(
                    at!["groups", index, "channels"],
                    "A channel can only be in one adaptive slowmode group.",
                );
            }
        }
    }

    if seen.len() > MAX_SLOWMODE_CHANNELS {
        issues.add(
            at!["groups"],
            format!("Adaptive slowmode can watch up to {MAX_SLOWMODE_CHANNELS} channels."),
        );
    }
}

// Checks on new members.

settings! {
    pub struct JoinProtection {
        pub screen_joins: bool = switch(false),

        /// The youngest account that can join, in milliseconds.
        pub minimum_account_age_ms: Option<i64> =
            int().between(60_000, 365 * 86_400_000).or_null(),

        /// Whether accounts need a profile picture.
        pub require_avatar: bool = switch(false),

        /// Patterns that usernames and display names can't match.
        pub blocked_username_pattern_dictionaries: Vec<String> = dictionary_ids().or_empty(),
        pub ..disguises: Disguises,

        pub screening_action: ScreeningAction =
            ScreeningAction::rule().default(ScreeningAction::Kick),

        /// The roles given when the action adds roles.
        pub screening_roles: Vec<String> = ids().at_most(10).or_empty(),
    }
}

choices! {
    /// What happens to a member who fails. Every one of them is logged either way.
    pub enum ScreeningAction {
        None,
        AddRoles,
        Kick,
        Ban,
    }
}
