//! AI Auto Moderation: what's checked, what counts, and what the server does about it.

mod accounts;
mod alt_patterns;
mod content;
mod flows;
mod kinds;
mod plan;
mod risk;
mod run;
mod scan_condition;
mod steps;
mod variables;

use indexmap::IndexMap;
use serde_json::Value;

pub use accounts::{AccountContent, AccountSurfaces};
pub use alt_patterns::{AltPattern, find_alt_pattern_problem};
pub use content::{
    CONTENT_FLOW, ContentAnalysis, CustomSignal, FilterBypass, GateSensitivity, Reads, ScanContext,
};
pub use flows::{CaseSubject, Flow, Level, Listens, Overflow, Review, ReviewSteps, Safety};
pub use kinds::{
    CONTENT_KINDS, FILTER_BYPASS, IMAGE_BACKUP, IMAGE_UNCHECKED, MESSAGE_REPORT,
    MODERATION_FALLBACK, MODERATOR_FLAG, REPORT_KINDS, RISK_KINDS, SignalKind, Source, SubjectKind,
    custom_kind,
};
pub use plan::{Analysis, Place, PlannedStep, Route};
pub use risk::{RISK_FLOW, RiskAnalysis, RiskCheck};
pub use run::{StepsOutcome, run_steps};
pub use scan_condition::compile as compile_scan_condition;
pub use steps::*;
pub use variables::{CASE_VARIABLES, MEMBER_VARIABLES, SCAN_VARIABLES, SIGNAL_VARIABLES};

use crate::actions::duration_within;
use crate::logging::Webhook;
use crate::plugins::Plugins;
use crate::rules::{Rule, choices, ids, int, number, record, settings, switch, text};

/// The longest a signal can count, in milliseconds.
pub const MAX_SIGNAL_LIFETIME: i64 = 90 * 86_400_000;

/// The most kinds of signal a server can configure.
const MAX_KIND_SETTINGS: usize = 200;

/// What the kind of every custom signal starts with.
pub const CUSTOM_KIND_PREFIX: &str = "repaint.content.custom.";

settings! {
    pub struct Detection {
        /// While it's off, nothing new is accepted. What's stored still expires, and cases can
        /// still be reviewed.
        pub enabled: bool = switch(false),

        /// Roles whose members can review cases, besides server admins.
        pub reviewer_roles: Vec<String> = ids().or_empty(),

        /// How long after an automatic punishment a flow doesn't punish the member again, unless
        /// it's more severe. At 0 nothing is left out.
        pub punishment_cooldown_ms: i64 = int().between(0, 3_600_000).default(60_000),

        /// How many days each flow's daily figures are kept for the Statistics page.
        pub statistics_days: i64 = int().between(0, 730).default(365),

        pub plugins: Plugins = Plugins::rule().filled(),
        pub alerts: Alerts = Alerts::rule().filled(),
        pub content_analysis: ContentAnalysis = ContentAnalysis::rule().filled(),

        /// Whether members' reports also send signals to flows that listen for them.
        pub report_signals: bool = switch(false),

        pub risk_analysis: RiskAnalysis = RiskAnalysis::rule().filled(),
        pub account_content: AccountContent = AccountContent::rule().filled(),
        pub alt_patterns: Vec<AltPattern> = alt_patterns::alt_patterns(),
        pub live: Live = Live::rule().filled(),

        /// Changes to how kinds of signal count. Others use their defaults.
        pub signals: IndexMap<String, KindSettings> = record(kind_name(), KindSettings::rule())
            .refine(
                |signals| signals.as_object().is_some_and(|kinds| kinds.len() <= MAX_KIND_SETTINGS),
                format!("Configure at most {MAX_KIND_SETTINGS} signal kinds."),
            )
            .refine(
                has_no_custom_kind,
                "Change a custom signal's weight and limits on the signal itself.",
            )
            .default(serde_json::json!({})),

        /// Those past the plan's limit are kept, but paused.
        pub flows: Vec<Flow> = flows::flows(),
    }

    /// Where cases are posted for moderators.
    pub struct Alerts {
        /// The channel must be age-restricted, since it's the one place flagged content is shown.
        /// Media is only scanned while there is one.
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),
        pub mention_roles: Vec<String> = ids().at_most(10).or_empty(),
        pub mention_again: MentionAgain = MentionAgain::rule().default(MentionAgain::Never),
    }

    /// How many signals make a channel hot on the Live page.
    pub struct Live {
        pub hot_signals_5m: i64 = int().between(1, 1_000).default(2),
        pub hot_signals_15m: i64 = int().between(1, 1_000).default(5),
    }

    /// How one kind of signal counts. Null keeps the kind's own default.
    pub struct KindSettings {
        /// Whether flows receive it. Its signals are stored either way.
        pub enabled: bool = switch(true),
        /// What one signal adds to a score.
        pub weight: Option<i64> = int().between(0, 1_000).or_null(),
        /// The lowest confidence at which a signal counts.
        pub min_confidence: Option<f64> = number().between(0, 1).or_null(),
        pub expires_after: Option<String> = lifetime().or_null(),
    }
}

choices! {
    /// When an open case mentions its roles again, at most every 10 minutes.
    pub enum MentionAgain {
        Never = "never",
        /// When a flow escalates it.
        Escalation = "escalation",
        /// Also when its score climbs a band.
        Band = "band",
    }
}

/// The name of a kind of signal, such as `repaint.content.category`.
pub(crate) fn kind_name() -> Rule {
    text()
        .at_most(100)
        .pattern(r"^[a-z0-9_]+(?:\.[a-z0-9_]+)+$")
        .or("Use a namespaced kind, such as repaint.content.category.")
}

/// How long a signal counts, such as `24h`.
pub(crate) fn lifetime() -> Rule {
    text().trim().refine(
        |value| duration_within(value, 60_000, MAX_SIGNAL_LIFETIME),
        "Use a duration from 1 minute to 90 days.",
    )
}

fn has_no_custom_kind(signals: &Value) -> bool {
    let mut kinds = signals
        .as_object()
        .into_iter()
        .flat_map(|kinds| kinds.keys());
    !kinds.any(|kind| kind.starts_with(CUSTOM_KIND_PREFIX))
}

impl Detection {
    /// The flows that run: those within the plan's limit that are on.
    pub fn running_flows(&self, limit: usize) -> impl Iterator<Item = &Flow> {
        self.flows.iter().take(limit).filter(|flow| flow.enabled)
    }

    /// Adds a built-in flow, unless the server has it or has no room. Returns whether it has it.
    fn add_flow(&mut self, id: &str, limit: usize, create: fn() -> Flow) -> bool {
        if self.flows.iter().any(|flow| flow.id == id) {
            return true;
        }
        let limit = limit.min(crate::tiers::Limit::DetectionFlows.ceiling() as usize);
        let has_room = self.flows.len() < limit;
        if has_room {
            self.flows.push(create());
        }
        has_room
    }
}
