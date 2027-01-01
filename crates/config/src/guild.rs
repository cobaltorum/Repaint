//! All of a server's settings, with those too small for a file of their own, and a member's.

use std::collections::HashSet;

use repaint_responses::{Object, definition, is_user_response};
use serde_json::json;

use crate::{
    actions::{at, deletion_delay, is_unique_by, template},
    automod::Automod,
    commands::Commands,
    detection::{Detection, kind_name, lifetime},
    dictionaries::{Dictionary, dictionaries},
    moderation::{
        AdaptiveSlowmode, BanRequests, Infractions, JoinProtection, Lockdown, MessageReports,
        QuickActions,
    },
    rules::{Issues, Rule, choices, id, ids, int, list, number, settings, switch, test, text, url},
    tiers::{Limit, Storage},
};

settings! {
    /// Everything a server can set.
    pub struct Guild {
        pub logging: Logging = Logging::rule().filled(),
        pub transcripts: Transcripts = Transcripts::rule().filled(),
        pub dashboard: Dashboard = Dashboard::rule().filled(),
        pub automod: Automod = Automod::rule().filled(),
        pub infractions: Infractions = Infractions::rule().filled(),
        pub ban_requests: BanRequests = BanRequests::rule().filled(),
        pub message_reports: MessageReports = MessageReports::rule().filled(),
        pub commands: Commands = Commands::rule_with_old().filled(),
        pub highlights: Highlights = Highlights::rule().filled(),
        pub quick_actions: QuickActions = QuickActions::rule().filled(),
        pub lockdown: Lockdown = Lockdown::rule().filled(),
        pub join_protection: JoinProtection = JoinProtection::rule().filled(),
        pub adaptive_slowmode: AdaptiveSlowmode = AdaptiveSlowmode::rule().filled(),
        pub storage: Storage = Storage::rule().filled(),
        pub detection: Detection = Detection::rule().filled(),
        pub responses: Responses = Responses::rule()
            .default(json!({ "error_delete_after_ms": null, "overrides": [] })),
        pub dictionaries: Vec<Dictionary> = dictionaries(),
    }
}

// Who can open a server's dashboard.

const ADMINISTRATOR: u64 = 8;
const MANAGE_SERVER: u64 = 32;

settings! {
    /// Besides the owner, administrators and members with Manage Server.
    pub struct Dashboard {
        pub users: Vec<String> = grants(),
        pub roles: Vec<String> = grants(),

        /// Who can open the moderation dashboard only. It doesn't let them change settings, or
        /// review reports, ban requests or cases, which have their own reviewers.
        pub moderation_users: Vec<String> = grants(),
        pub moderation_roles: Vec<String> = grants(),

        /// Whether a setting that makes Repaint act takes the Discord permission to do that
        /// yourself, such as Ban Members for a rule that bans. Only the owner and administrators
        /// can turn it off.
        pub require_editor_permissions: bool = switch(true),
    }
}

fn grants() -> Rule {
    list(id().or("Provide a Discord ID."))
        .at_most(100)
        .or_empty()
}

/// A member, as Discord describes them now.
#[derive(Clone, Copy, Debug)]
pub struct Member<'m> {
    pub user_id: &'m str,
    pub is_owner: bool,
    pub roles: &'m [String],
    /// What their roles allow in the whole server.
    pub permissions: u64,
}

impl Member<'_> {
    fn has_any(&self, permissions: u64) -> bool {
        self.permissions & permissions != 0
    }

    fn has_role(&self, roles: &[String]) -> bool {
        self.roles.iter().any(|role| roles.contains(role))
    }

    /// Whether they can delete evidence. Adding it takes no more than punishing does.
    pub fn can_manage_evidence(&self, manager_roles: &[String]) -> bool {
        self.is_owner || self.has_any(ADMINISTRATOR | MANAGE_SERVER) || self.has_role(manager_roles)
    }
}

/// What a member can do on the dashboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Access {
    /// Read and change settings.
    pub settings: bool,
    /// Open the moderation dashboard, as everyone with the settings can.
    pub moderation: bool,
    /// Change who has access.
    pub grants: bool,
}

impl Dashboard {
    pub fn access(&self, member: Member<'_>) -> Access {
        let grants = member.is_owner || member.has_any(ADMINISTRATOR);
        let settings = grants
            || member.has_any(MANAGE_SERVER)
            || self.users.iter().any(|user| user == member.user_id)
            || member.has_role(&self.roles);
        let moderation = settings
            || self
                .moderation_users
                .iter()
                .any(|user| user == member.user_id)
            || member.has_role(&self.moderation_roles);

        Access {
            settings,
            moderation,
            grants,
        }
    }
}

// Where each kind of thing is logged, and what's left out.

/// The most channels one kind of log can go to.
pub const MAX_LOG_CHANNELS: usize = 5;

settings! {
    /// A webhook Repaint posts through. The dashboard never sees its URL.
    pub struct Webhook {
        /// The full URL, including its token.
        pub url: String = url(),
        /// The channel it's in.
        pub channel_id: String = id(),
    }

    /// Where one kind of log goes.
    pub struct Destination {
        /// Every log is sent to each. With none, the log is off.
        pub webhooks: Vec<Webhook> = list(Webhook::rule())
            .at_most(MAX_LOG_CHANNELS)
            .refine(
                |webhooks| is_unique_by(webhooks, "channel_id"),
                "Each channel can only be picked once.",
            )
            .or_empty(),
    }

    pub struct InfractionLog {
        pub ..destination: Destination,
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct EvidenceLog {
        pub ..destination: Destination,
        /// Whether evidence is logged even when the infraction's own log was edited to show it.
        pub always_send: bool = switch(false),
    }

    pub struct QuickActionLog {
        pub ..destination: Destination,
        /// Channels and categories left out, with everything in them.
        pub ignored_channels: Vec<String> = ignored(),
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct MessageLog {
        pub ..destination: Destination,
        pub events: Vec<MessageEvent> = list(MessageEvent::rule()).default(MessageEvent::ALL),
        /// Whether bots' and webhooks' messages are left out.
        pub ignore_bots: bool = switch(false),
        pub ignored_channels: Vec<String> = ignored(),
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct MemberLog {
        pub ..destination: Destination,
        pub events: Vec<MemberEvent> = list(MemberEvent::rule()).default(MemberEvent::ALL),
        pub ignore_bots: bool = switch(false),
        pub ignored_users: Vec<String> = ignored(),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct ChannelLog {
        pub ..destination: Destination,
        pub events: Vec<ServerEvent> = list(ServerEvent::rule()).default(ServerEvent::ALL),
        pub ignored_channels: Vec<String> = ignored(),
    }

    pub struct RoleLog {
        pub ..destination: Destination,
        pub events: Vec<ServerEvent> = list(ServerEvent::rule()).default(ServerEvent::ALL),
        pub ignored_roles: Vec<String> = ignored(),
    }

    pub struct Logging {
        /// Where Alert actions post, for Repaint's rules and Discord's.
        pub automod: Destination = Destination::rule().filled(),
        pub infractions: InfractionLog = InfractionLog::rule().filled(),
        /// When it's off, evidence that couldn't be shown by editing the infraction's log is
        /// logged with infractions.
        pub evidence: EvidenceLog = EvidenceLog::rule().filled(),
        pub quick_mutes: QuickActionLog = QuickActionLog::rule().filled(),
        pub quick_purges: QuickActionLog = QuickActionLog::rule().filled(),
        /// What moderators see after a quick mute: how it went, the purged messages as a file,
        /// and why one couldn't run.
        pub quick_mute_results: Destination = Destination::rule().filled(),
        pub quick_purge_results: Destination = Destination::rule().filled(),
        /// Reports once they're closed, by a reviewer or by Repaint.
        pub reports: Destination = Destination::rule().filled(),
        /// Ban requests once they're closed, by a reviewer or by Repaint.
        pub ban_requests: Destination = Destination::rule().filled(),
        /// Tells requesters how their ban request went. When it's off, that's posted in the
        /// review channel.
        pub ban_request_results: Destination = Destination::rule().filled(),
        pub messages: MessageLog = MessageLog::rule().filled(),
        pub members: MemberLog = MemberLog::rule().filled(),
        pub channels: ChannelLog = ChannelLog::rule().filled(),
        pub join_protection: Destination = Destination::rule().filled(),
        pub name_filter: Destination = Destination::rule().filled(),
        /// AI Auto Moderation's cases, which never hold flagged content.
        pub detection: Destination = Destination::rule().filled(),
        pub roles: RoleLog = RoleLog::rule().filled(),
    }
}

choices! {
    pub enum MessageEvent {
        Delete,
        Update,
        BulkDelete,
    }

    pub enum MemberEvent {
        Join,
        Leave,
        Update,
    }

    pub enum ServerEvent {
        Create,
        Update,
        Delete,
    }
}

fn ignored() -> Rule {
    ids().at_most(500).or_empty()
}

// Every webhook in a server's settings.

/// Lists each setting that posts somewhere, always in the same order.
macro_rules! destinations {
    ($guild:expr, $slice:ident) => {
        vec![
            $guild.message_reports.webhook.$slice(),
            $guild.ban_requests.webhook.$slice(),
            $guild.detection.alerts.webhook.$slice(),
            $guild.detection.risk_analysis.peaks.webhook.$slice(),
            $guild.infractions.media_evidence.webhook.$slice(),
            $guild.logging.automod.webhooks.$slice(),
            $guild.logging.infractions.destination.webhooks.$slice(),
            $guild.logging.evidence.destination.webhooks.$slice(),
            $guild.logging.quick_mutes.destination.webhooks.$slice(),
            $guild.logging.quick_purges.destination.webhooks.$slice(),
            $guild.logging.quick_mute_results.webhooks.$slice(),
            $guild.logging.quick_purge_results.webhooks.$slice(),
            $guild.logging.reports.webhooks.$slice(),
            $guild.logging.ban_requests.webhooks.$slice(),
            $guild.logging.ban_request_results.webhooks.$slice(),
            $guild.logging.messages.destination.webhooks.$slice(),
            $guild.logging.members.destination.webhooks.$slice(),
            $guild.logging.channels.destination.webhooks.$slice(),
            $guild.logging.join_protection.webhooks.$slice(),
            $guild.logging.name_filter.webhooks.$slice(),
            $guild.logging.detection.webhooks.$slice(),
            $guild.logging.roles.destination.webhooks.$slice(),
        ]
    };
}

impl Guild {
    /// The webhooks of each setting that posts somewhere. The order is always the same, so two
    /// servers' lists can be compared by position.
    pub fn destinations(&self) -> Vec<&[Webhook]> {
        destinations!(self, as_slice)
    }

    /// The same, to fill in or hide their URLs.
    pub fn destinations_mut(&mut self) -> Vec<&mut [Webhook]> {
        destinations!(self, as_mut_slice)
    }
}

// Other bots and apps that send Repaint signals.

/// What an app is called. A server's own ones start with `own.`.
pub(crate) fn app_id() -> Rule {
    text()
        .pattern(r"^(?:own\.)?[a-z][a-z0-9_]{1,31}$")
        .or("Use up to 32 lowercase letters, digits, or _, with own. before a server's own app.")
        .refine(
            |id| id != "repaint" && id != "own",
            "That name is Repaint's.",
        )
}

settings! {
    /// The apps a server connected.
    pub struct Plugins {
        /// How long an app can be quiet before new cases note that it wasn't checked.
        pub quiet_after_minutes: i64 = int().between(5, 1_440).default(15),

        /// Those past the plan's limit are kept, but paused.
        pub apps: Vec<PluginApp> = list(PluginApp::rule())
            .at_most(Limit::PluginApps.ceiling() as usize)
            .refine(|apps| is_unique_by(apps, "id"), "Connect each app once.")
            .or_empty(),
    }

    pub struct PluginApp {
        pub id: String = app_id(),
        /// The name of a server's own app. Others are named by whoever runs Repaint.
        pub name: Option<String> = text().trim().at_least(1).at_most(40).or_null(),
        /// The kinds of its signals that count. Being listed turns one on.
        pub kinds: Vec<PluginKind> = list(PluginKind::rule())
            .at_most(30)
            .refine(|kinds| is_unique_by(kinds, "kind"), "Turn each kind on once.")
            .or_empty(),
    }
    check check_app;

    pub struct PluginKind {
        /// The app's ID, a dot and a name.
        pub kind: String = kind_name(),
        /// The name moderators see, as it was when the kind was turned on.
        pub label: String = text().trim().at_least(1).at_most(60),
        /// What one signal adds to a score.
        pub weight: i64 = int().between(0, 1_000),
        /// The lowest confidence at which a signal counts.
        pub min_confidence: f64 = number().between(0, 1).default(0),
        pub expires_after: String = lifetime().default("14d"),
    }
}

/// Whether a kind is one an app can send.
pub fn is_kind_of(app_id: &str, kind: &str) -> bool {
    let name = kind
        .strip_prefix(app_id)
        .and_then(|rest| rest.strip_prefix('.'));
    name.is_some_and(|name| {
        (1..=40).contains(&name.len())
            && name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    })
}

fn check_app(app: &PluginApp, issues: &mut Issues) {
    if app.id.starts_with("own.") != app.name.is_some() {
        issues.add(at!["name"], "Name a server's own app, and no other.");
    }

    for (index, kind) in app.kinds.iter().enumerate() {
        if !is_kind_of(&app.id, &kind.kind) {
            issues.add(
                at!["kinds", index, "kind"],
                "A kind belongs to the app it's listed under.",
            );
        }
    }
}

// The messages a server changed.

settings! {
    pub struct Responses {
        /// How long until error messages are deleted.
        pub error_delete_after_ms: Option<i64> = int().positive().most(20_000.0).or_null(),
        pub overrides: Vec<ResponseOverride> = list(ResponseOverride::rule()).or_empty(),
    }
    check check_overrides;

    pub struct ResponseOverride {
        pub key: String = test(
            |key| {
                key.and_then(|key| key.as_str())
                    .is_some_and(|key| definition(key).is_some() && !is_user_response(key))
            },
            "Unknown or non-guild response key.",
        ),
        /// Whether the message is sent at all.
        pub enabled: bool = switch(true),
        pub template: Object = template(),
        /// The message's own files that the server took out.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub removed_attachments: Option<Vec<String>> =
            list(text().at_least(1).at_most(64)).at_most(16).optional(),
    }
}

fn check_overrides(responses: &Responses, issues: &mut Issues) {
    let mut keys = HashSet::new();
    for (index, response) in responses.overrides.iter().enumerate() {
        let key = &response.key;
        let attachments = definition(key).map(|definition| &definition.attachments);
        let removed = response.removed_attachments.iter().flatten().enumerate();
        for (attachment_index, name) in removed {
            if !attachments.is_some_and(|attachments| attachments.contains_key(name)) {
                issues.add(
                    at!["overrides", index, "removed_attachments", attachment_index],
                    format!("Response \"{key}\" has no built-in attachment \"{name}\"."),
                );
            }
        }

        if !keys.insert(key) {
            issues.add(
                at!["overrides", index, "key"],
                format!("Duplicate response override \"{key}\"."),
            );
        }
    }
}

// Messages that tell members when a word they follow comes up.

settings! {
    pub struct Highlights {
        pub enabled: bool = switch(false),

        /// How many patterns one member can have.
        pub max_patterns: i64 = int()
            .positive()
            .most(Limit::HighlightPatterns.ceiling() as f64)
            .default(15),

        /// The shortest time between two notifications caused by the same author.
        pub notification_cooldown_ms: i64 = deletion_delay().default(15_000),
    }

    /// What a member changed about their own notifications.
    pub struct HighlightNotification {
        pub enabled: bool = switch(true),
        /// Repaint's own message when it's missing.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub template: Option<Object> = template().optional(),
    }
}

// Reminders that something has waited too long for review.

settings! {
    pub struct Reminder {
        pub enabled: bool = switch(false),

        /// How long the oldest one must have waited, in milliseconds.
        pub after_ms: i64 = int().between(300_000, 604_800_000).default(3_600_000),

        /// The shortest time between two reminders, in milliseconds.
        pub repeat_ms: i64 = int().between(900_000, 604_800_000).default(21_600_000),

        pub mention_roles: Vec<String> = ids().at_most(10).or_empty(),
    }
}

// Copies of messages kept with the actions that removed them.

settings! {
    pub struct Transcripts {
        pub enabled: bool = switch(true),

        /// How many days they can be opened for. Without a number they're kept as long as the
        /// plan allows.
        pub retention_days: Option<i64> = int().between(7, 365).or_null(),
    }
}

// What members set for themselves, in every server.

settings! {
    pub struct User {
        pub highlights: UserHighlights = UserHighlights::rule().filled(),
    }

    pub struct UserHighlights {
        pub notification: Option<HighlightNotification> = HighlightNotification::rule().or_null(),
    }
}
