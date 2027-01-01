//! The plans a server can be on, what each allows, and how much is stored.

use std::collections::HashMap;

use repaint_text::{format_number, trim};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    Guild,
    actions::at,
    rules::{Issue, PathPart, Rule, Settings, boolean, int, settings},
};

/// A plan, from lowest to highest. Its ID is its position.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Tier {
    /// Every server's without a grant.
    #[default]
    Swatch,
    Paintbrush,
}

impl Tier {
    pub const ALL: [Self; 2] = [Self::Swatch, Self::Paintbrush];

    pub fn id(self) -> u8 {
        self as u8
    }

    pub fn from_id(id: i64) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|tier| i64::from(tier.id()) == id)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Swatch => "Swatch",
            Self::Paintbrush => "Paintbrush",
        }
    }

    /// Reads a plan from its ID or name.
    pub fn parse(text: &str) -> Option<Self> {
        let text = trim(text);
        Self::ALL
            .into_iter()
            .find(|tier| tier.id().to_string() == text || tier.name().eq_ignore_ascii_case(text))
    }
}

/// How a limit is enforced.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LimitKind {
    /// Caps the items of a settings list. Extra items after a downgrade are paused.
    Config,
    /// Caps a number setting. The cap is used when the saved value is higher.
    Setting,
    /// Caps a server's open rows. New ones wait until the count drops.
    Record,
    /// Caps how long data is kept.
    Retention,
    /// Caps how many bytes a server stores.
    Storage,
    /// Caps how much of a paid service a server uses in a period.
    Budget,
}

#[derive(Debug, Serialize)]
pub struct LimitDefinition {
    pub kind: LimitKind,
    pub label: &'static str,
    /// What follows the number, such as "rules" or "days".
    pub unit: &'static str,
    /// The limit on each plan, by its ID.
    pub values: [i64; Tier::ALL.len()],
}

macro_rules! limits {
    ($($limit:ident = $key:literal: $kind:ident, $label:literal, $unit:literal, $values:expr;)*) => {
        /// Something plans allow different amounts of.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Limit { $($limit,)* }

        impl Limit {
            pub const ALL: &[Self] = &[$(Self::$limit,)*];

            /// What overrides are saved under.
            pub fn key(self) -> &'static str {
                match self { $(Self::$limit => $key,)* }
            }

            pub fn definition(self) -> &'static LimitDefinition {
                match self {
                    $(Self::$limit => &LimitDefinition {
                        kind: LimitKind::$kind,
                        label: $label,
                        unit: $unit,
                        values: $values,
                    },)*
                }
            }
        }
    };
}

const MB: i64 = 1_024 * 1_024;
const GB: i64 = 1_024 * MB;

limits! {
    AutomodRules = "automod_rules": Config, "Automod rules", "rules", [25, 40];
    AutomodNameRules = "automod_name_rules": Config, "Automod name rules", "name rules", [5, 10];
    AutomodMessages = "automod_messages": Config, "Automod messages", "messages", [50, 100];
    CustomCommands = "custom_commands": Config, "Custom commands", "commands", [20, 30];
    CustomCommandTables = "custom_command_tables": Config, "Custom command tables", "tables", [5, 10];
    CustomCommandTableEntries = "custom_command_table_entries": Config, "Entries per table", "entries", [100, 250];
    OpenMessageReports = "open_message_reports": Record, "Open message reports", "reports", [20, 40];
    AccountFingerprints = "account_fingerprints": Record, "Account fingerprints", "members", [100_000, 250_000];
    AccountLinks = "account_links": Record, "Linked accounts", "links", [1_000, 2_500];
    PendingBanRequests = "pending_ban_requests": Record, "Pending ban requests", "requests", [25, 50];
    ApiRequestsPerMinute = "api_requests_per_minute": Setting, "API requests per minute", "requests", [60, 120];
    QuickActionsPerMember = "quick_actions_per_member": Setting, "Quick actions per member", "of each type", [10, 20];
    HighlightPatterns = "highlight_patterns": Setting, "Highlights per member", "highlights", [15, 50];
    TranscriptRetentionDays = "transcript_retention_days": Setting, "Transcript retention", "days", [14, 30];
    AuditLogRetentionDays = "audit_log_retention_days": Retention, "Audit log retention", "days", [30, 60];
    ErrorLogRetentionDays = "error_log_retention_days": Retention, "Error log retention", "days", [14, 30];
    LiveEvents = "live_events": Retention, "Live feed", "signals", [2_000, 3_000];
    LiveSecondMinutes = "live_second_minutes": Retention, "Live per-second history", "minutes", [30, 45];
    LiveMinuteHours = "live_minute_hours": Retention, "Live per-minute history", "hours", [24, 36];
    MessageAgeDays = "message_age_days": Retention, "Cached message age", "days", [7, 14];
    MessageStorageBytes = "message_storage_bytes": Storage, "Cached messages", "bytes", [GB, 2 * GB];
    TranscriptStorageBytes = "transcript_storage_bytes": Storage, "Transcripts", "bytes", [GB, 2 * GB];
    MediaStorageBytes = "media_storage_bytes": Storage, "Transcript media", "bytes", [GB, 4 * GB];
    MediaFileBytes = "media_file_bytes": Storage, "Largest saved file", "bytes", [50 * MB, 100 * MB];
    DetectionStorageBytes = "detection_storage_bytes": Storage, "AI Auto Moderation data", "bytes", [256 * MB, 512 * MB];
    JevScansPerMinute = "jev_scans_per_minute": Budget, "AI scans per minute", "scans", [30, 30];
    JevScansPerDay = "jev_scans_per_day": Budget, "AI scans per day", "scans", [5_000, 5_000];
    // Jev bills input tokens ($0.042 a million, text and images alike), so this holds a server
    // under $0.50 a month on either plan, whatever its scan settings. The daily scans above still
    // cap bursts.
    JevTokensPerMonth = "jev_tokens_per_month": Budget, "AI tokens per month", "tokens", [11_000_000, 11_000_000];
    CustomSignals = "custom_signals": Config, "Custom signals", "signals", [10, 15];
    PluginApps = "plugin_apps": Config, "Plugin apps", "apps", [3, 5];
    DetectionFlows = "detection_flows": Config, "Detection flows", "flows", [5, 8];
    OpenCases = "open_cases": Record, "Open cases", "cases", [50, 100];
    CaseAgeDays = "case_age_days": Retention, "Open case age", "days", [14, 30];
    SignalRetentionDays = "signal_retention_days": Retention, "Signal retention", "days", [14, 21];
}

/// The longest any plan keeps a message, which the privacy policy promises.
pub const MAX_MESSAGE_AGE_DAYS: i64 = 14;

/// The longest the content behind a case is kept, whatever the plan.
pub const MAX_EVIDENCE_CONTENT_DAYS: i64 = 14;

/// How far above the highest plan a settings list may go, so an override has room.
const CEILING_FACTOR: i64 = 10;

impl Limit {
    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|limit| limit.key() == key)
    }

    pub fn on(self, tier: Tier) -> i64 {
        self.definition().values[usize::from(tier.id())]
    }

    /// The most any plan allows.
    pub fn highest(self) -> i64 {
        self.definition().values.into_iter().max().unwrap_or(0)
    }

    /// Whether saved settings are held to [`Self::ceiling`].
    pub fn has_ceiling(self) -> bool {
        self.definition().kind == LimitKind::Config || self == Self::HighlightPatterns
    }

    /// The most saved settings can hold, whatever the plan or its overrides.
    pub fn ceiling(self) -> i64 {
        self.highest() * CEILING_FACTOR
    }

    /// The lowest plan that allows more than a value.
    pub fn tier_above(self, value: i64) -> Option<Tier> {
        Tier::ALL.into_iter().find(|tier| self.on(*tier) > value)
    }

    /// What someone over a limit is told.
    pub fn message(self, limit: i64) -> String {
        let allowance = format!("Your plan allows {limit} {}.", self.definition().unit);
        match self.tier_above(limit) {
            Some(tier) => format!("{allowance} {} allows {}.", tier.name(), self.on(tier)),
            None => allowance,
        }
    }
}

/// What one server is allowed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerLimits([i64; Limit::ALL.len()]);

impl ServerLimits {
    /// A plan's limits, raised by the server's overrides. An override never lowers one, and one
    /// for a limit that no longer exists does nothing.
    pub fn new<'k>(tier: Tier, overrides: impl IntoIterator<Item = (&'k str, i64)>) -> Self {
        let mut limits = [0; Limit::ALL.len()];
        for limit in Limit::ALL {
            limits[*limit as usize] = limit.on(tier);
        }

        for (key, value) in overrides {
            if let Some(limit) = Limit::from_key(key) {
                let current = &mut limits[limit as usize];
                *current = value.max(*current);
            }
        }

        Self(limits)
    }

    pub fn get(&self, limit: Limit) -> i64 {
        self.0[limit as usize]
    }
}

/// What a server's stored data is counted as.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageKind {
    Messages,
    Transcripts,
    Media,
    Detection,
}

impl StorageKind {
    pub const ALL: [Self; 4] = [
        Self::Messages,
        Self::Transcripts,
        Self::Media,
        Self::Detection,
    ];

    pub fn quota(self) -> Limit {
        match self {
            Self::Messages => Limit::MessageStorageBytes,
            Self::Transcripts => Limit::TranscriptStorageBytes,
            Self::Media => Limit::MediaStorageBytes,
            Self::Detection => Limit::DetectionStorageBytes,
        }
    }
}

/// Writes a size in its largest unit, such as `1.5 GB`.
pub fn format_bytes(bytes: i64) -> String {
    for (unit, name) in [(GB, "GB"), (MB, "MB"), (1_024, "KB")] {
        if bytes >= unit {
            let tenths = (bytes as f64 / unit as f64 * 10.0).round();
            return format!("{} {name}", format_number(tenths / 10.0));
        }
    }
    format!("{bytes} B")
}

// Holds settings to what a server's plan allows when they're saved.

/// Something in the settings that a plan limits.
struct Limited<'g> {
    limit: Limit,
    path: Vec<PathPart>,
    /// How much of it there is.
    value: i64,
    /// Tells apart what one limit applies to, such as each table's entries.
    name: &'g str,
}

impl Guild {
    /// Finds what goes over the server's limits. What was already `saved` can stay when a plan
    /// ends, as long as it doesn't grow.
    pub fn over_limits(&self, limits: &ServerLimits, saved: Option<&Self>) -> Vec<Issue> {
        let saved: HashMap<(Limit, &str), i64> = saved
            .into_iter()
            .flat_map(Self::limited)
            .map(|found| ((found.limit, found.name), found.value))
            .collect();

        self.limited()
            .into_iter()
            .filter(|found| {
                let before = saved.get(&(found.limit, found.name));
                found.value > limits.get(found.limit).max(before.copied().unwrap_or(0))
            })
            .map(|found| Issue::new(found.path, found.limit.message(limits.get(found.limit))))
            .collect()
    }

    fn limited(&self) -> Vec<Limited<'_>> {
        use Limit::*;

        let one = |limit, path: &[PathPart], value| Limited {
            limit,
            path: path.to_vec(),
            value,
            name: "",
        };

        let list = |limit, path: &[PathPart], length: usize| one(limit, path, length as i64);
        let automod = &self.automod;
        let detection = &self.detection;
        let signals = &detection.content_analysis.custom_signals;
        let commands = &self.commands;

        let mut limited = vec![
            list(AutomodRules, &at!["automod", "rules"], automod.rules.len()),
            list(
                AutomodNameRules,
                &at!["automod", "name_rules"],
                automod.name_rules.len(),
            ),
            list(
                AutomodMessages,
                &at!["automod", "messages"],
                automod.messages.len(),
            ),
            list(
                DetectionFlows,
                &at!["detection", "flows"],
                detection.flows.len(),
            ),
            list(
                PluginApps,
                &at!["detection", "plugins", "apps"],
                detection.plugins.apps.len(),
            ),
            list(
                CustomSignals,
                &at!["detection", "content_analysis", "custom_signals"],
                signals.len(),
            ),
            list(
                CustomCommands,
                &at!["commands", "custom"],
                commands.custom.len(),
            ),
            list(
                CustomCommandTables,
                &at!["commands", "tables"],
                commands.tables.len(),
            ),
        ];

        let tables = commands.tables.iter().enumerate();
        limited.extend(tables.map(|(index, table)| Limited {
            limit: CustomCommandTableEntries,
            path: at!["commands", "tables", index, "entries"].into(),
            value: table.entries.len() as i64,
            name: &table.name,
        }));
        limited.extend([
            one(
                QuickActionsPerMember,
                &at!["quick_actions", "max_actions_per_user"],
                self.quick_actions.max_actions_per_user,
            ),
            one(
                HighlightPatterns,
                &at!["highlights", "max_patterns"],
                self.highlights.max_patterns,
            ),
            one(
                TranscriptRetentionDays,
                &at!["transcripts", "retention_days"],
                // Taking the number away counts as asking for more than any plan has.
                self.transcripts.retention_days.unwrap_or(i64::MAX),
            ),
        ]);

        limited
    }
}

// Making room before a server's storage fills up.

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

settings! {
    pub struct Storage {
        pub cleanup: Cleanup = Cleanup::rule().filled(),
    }

    pub struct Cleanup {
        /// On to start with, since many features read stored messages.
        pub messages: CleanupRule = cleanup(true, 80, None),
        /// Transcripts go whole, with their media.
        pub transcripts: CleanupRule = cleanup(false, 75, Some(30 * DAY)),
        pub media: CleanupRule = cleanup(false, 75, Some(30 * DAY)),
        /// Never removes open cases. On to start with, since detection stops recording signals
        /// once its storage is full.
        pub detection: CleanupRule = cleanup(true, 75, None),
    }

    pub struct CleanupRule {
        pub enabled: bool = boolean(),
        /// How full storage is when a cleanup starts, in percent.
        pub trigger_percent: i64 = int().between(50, 99),
        /// How full it is when a cleanup stops.
        pub target_percent: i64 = int().between(0, 95),
        /// Only older items are deleted, in milliseconds.
        pub older_than_ms: Option<i64> = int().between(HOUR, 365 * DAY).nullable(),
        /// Whether newer ones go too when the older ones aren't enough.
        pub bypass_overflow: bool = boolean(),
    }
}

fn cleanup(enabled: bool, target_percent: i64, older_than_ms: Option<i64>) -> Rule {
    CleanupRule::rule()
        .refine_at(
            |rule: &Value| rule["target_percent"].as_f64() < rule["trigger_percent"].as_f64(),
            at!["target_percent"],
            "Clean down to a lower percentage than the one cleanup starts at.",
        )
        .default(json!({
            "enabled": enabled,
            "trigger_percent": 90,
            "target_percent": target_percent,
            "older_than_ms": older_than_ms,
            "bypass_overflow": false,
        }))
}
