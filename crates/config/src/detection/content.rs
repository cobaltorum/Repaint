//! Content Analysis: which messages are scanned, and what they're checked for.

use std::collections::HashSet;

use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use super::kinds::{IMAGE_BACKUP, IMAGE_UNCHECKED, SignalKind, Source};
use super::scan_condition::scan_condition;
use super::{CUSTOM_KIND_PREFIX, CaseSubject, Detection, Flow, lifetime};
use crate::actions::is_unique_by;
use crate::dictionaries::dictionary_ids;
use crate::rules::{Rule, choices, ids, int, list, number, settings, switch, text};
use crate::tiers::Limit;

/// The ID of the flow that's added when scanning is turned on.
pub const CONTENT_FLOW: &str = "content";

/// The ID and name of the built-in check for blocked terms, which custom signals can't take.
const FILTER_BYPASS: (&str, &str) = ("filter_bypass", "filter bypass");

/// The highest score Jev gives. It starts at 0.
const MAX_EVIDENCE: f64 = 4.0;

settings! {
    pub struct ContentAnalysis {
        /// Whether content is scanned, which sends it to Jev and OpenAI.
        pub enabled: bool = switch(false),

        /// Whether media posted without text reuses the answer an identical post just got.
        pub reuse_results: bool = switch(false),

        /// Whether OpenAI checks images that Jev can't, and those neither can are flagged.
        pub image_backup: bool = switch(false),

        /// How readily text reaches Jev while OpenAI checks it first. Lenient sends more.
        pub gate_sensitivity: GateSensitivity =
            GateSensitivity::rule().default(GateSensitivity::Medium),

        /// The score of confirmed cases at which a member's messages are scanned first.
        pub priority_threshold: f64 = number().least(0.5).most(10.0).default(2),

        /// How many days it takes for a case's part of that score to halve.
        pub priority_half_life_days: i64 = int().between(1, 60).default(7),

        /// The most of the storage that lists of skipped messages take. Past it only a daily
        /// count of the oldest is kept.
        pub skipped_storage_percent: i64 = int().between(1, 50).default(25),

        /// Whether a server with too few scans shares them among its channels by risk, instead of
        /// scanning messages in turn.
        pub sampling: bool = switch(false),

        pub rescan_edits: bool = switch(false),

        /// Whether messages that were passed over are scanned once their channel turns heated.
        pub rescan_hot_channels: bool = switch(false),

        /// The most of one member's messages scanned again in a day.
        pub rescans_per_member: i64 = int().between(1, 100).default(20),

        /// The only channels and categories scanned. Empty scans every channel.
        pub include_channels: Vec<String> = ids().at_most(250).or_empty(),
        pub exclude_channels: Vec<String> = ids().at_most(250).or_empty(),

        /// Roles whose members' messages are never scanned or sent as context.
        pub immune_roles: Vec<String> = ids().at_most(25).or_empty(),

        pub context: ScanContext = ScanContext::rule().filled(),

        /// Only reads media on messages where this holds. Empty reads all of it.
        pub media_when: String = scan_condition(),

        pub filter_bypass: FilterBypass = FilterBypass::rule().filled(),

        /// Those past the plan's limit are kept, but paused.
        pub custom_signals: Vec<CustomSignal> = list(CustomSignal::rule())
            .at_most(Limit::CustomSignals.ceiling() as usize)
            .refine(
                |signals| is_unique_by(signals, "id"),
                "Give every custom signal its own ID.",
            )
            .refine(has_unique_names, "Give every custom signal its own name.")
            .refine(
                can_be_asked,
                "A signal asked only when a flow asks is asked about messages, so it must read them.",
            )
            .or_empty(),
    }

    /// How much of what surrounds a message is sent to Jev.
    pub struct ScanContext {
        /// Earlier messages in the channel.
        pub recent_messages: i64 = int().between(0, 20).default(10),
        /// Messages up a chain of replies.
        pub reply_chain: i64 = int().between(0, 6).default(3),
        /// Earlier flagged messages about the member or channel.
        pub earlier_flagged: i64 = int().between(0, 10).default(5),
        /// The characters sent of each of those messages.
        pub characters: i64 = int().between(100, 1_000).default(500),
    }

    /// The built-in check for blocked terms spelled to get past a filter. Jev judges it from the
    /// terms; Repaint matches none itself.
    pub struct FilterBypass {
        pub enabled: bool = switch(false),
        /// The evidence score from which it becomes a signal.
        pub cutoff: f64 = cutoff(),
        /// Whether the keywords and patterns of Discord's own AutoMod are blocked terms too.
        pub use_automod_rules: bool = switch(false),
        pub word_dictionaries: Vec<String> = dictionary_ids().or_empty(),
        pub pattern_dictionaries: Vec<String> = dictionary_ids().or_empty(),
        /// Only asks about messages where this holds. Empty asks about all of them.
        pub ask_when: String = scan_condition(),
    }

    /// A server's own check.
    pub struct CustomSignal {
        /// Its kind has it, so changing it starts the signal over.
        pub id: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_]{0,31}$")
            .or("Use up to 32 lowercase letters, digits, or _.")
            .refine(
                |id| id != FILTER_BYPASS.0,
                "That ID belongs to a built-in signal.",
            ),
        /// The name moderators see.
        pub name: String = text().trim().at_least(1).at_most(80).refine(
            |name| comparable(name) != FILTER_BYPASS.1,
            "That name belongs to a built-in signal.",
        ),
        /// What Jev looks for, in plain words.
        pub instructions: String = text().trim().at_least(1).at_most(1_000),
        pub enabled: bool = switch(true),
        /// The evidence score from which it becomes a signal.
        pub cutoff: f64 = cutoff(),
        /// What one signal adds to a score.
        pub weight: i64 = int().between(0, 1_000).default(100),
        /// The lowest confidence at which a signal counts.
        pub min_confidence: f64 = number().between(0, 1).default(0),
        pub expires_after: String = lifetime().default("24h"),
        /// Only asks about messages where this holds. Empty asks about all of them.
        pub ask_when: String = scan_condition(),
        /// Whether scans leave it out, and only a flow's Ask Jev step asks it.
        pub only_when_asked: bool = switch(false),
        pub reads: Reads = Reads::rule().default(Reads::Messages),
    }
}

choices! {
    pub enum GateSensitivity {
        Lenient = "lenient",
        Medium = "medium",
        Strict = "strict",
    }

    /// What a custom signal is asked about.
    pub enum Reads {
        Messages = "messages",
        /// Members' profiles.
        Accounts = "accounts",
        Both = "both",
    }
}

fn cutoff() -> Rule {
    number().least(0.5).most(MAX_EVIDENCE).default(2)
}

/// A name as people compare them: without case or look-alike forms of characters.
fn comparable(name: &Value) -> String {
    let name = name.as_str().unwrap_or_default();
    name.nfkc().collect::<String>().to_lowercase()
}

fn has_unique_names(signals: &Value) -> bool {
    let mut names = HashSet::new();
    let mut signals = signals.as_array().into_iter().flatten();
    signals.all(|signal| names.insert(comparable(&signal["name"])))
}

fn can_be_asked(signals: &Value) -> bool {
    let mut signals = signals.as_array().into_iter().flatten();
    signals.all(|signal| signal["only_when_asked"] != true || signal["reads"] != "accounts")
}

impl Flow {
    /// The flow that's added when scanning is turned on. The server can change it from then on.
    pub fn content() -> Self {
        Self::built_in(serde_json::json!({
            "id": CONTENT_FLOW,
            "name": "Content Analysis",
            "listens": { "sources": [Source::Content] },
            "case_subject": CaseSubject::Member,
            "overflow": "expire_oldest",
            "levels": [{
                "min_score": 100,
                "review": "manual",
                "steps": [{ "type": "DeleteContent" }, { "type": "Notify" }, { "type": "Log" }],
            }],
        }))
    }

    /// Whether it receives content signals: all of them, or some custom ones.
    fn receives_content(&self) -> bool {
        self.listens.sources.contains(&Source::Content) || self.listens_to_any(CUSTOM_KIND_PREFIX)
    }

    /// Whether it receives everything the backup image check reports.
    pub fn receives_image_backup(&self) -> bool {
        IMAGE_KINDS
            .iter()
            .all(|kind| self.listens_to(kind.source, kind.kind))
    }
}

const IMAGE_KINDS: [&SignalKind; 2] = [&IMAGE_BACKUP, &IMAGE_UNCHECKED];

impl Detection {
    /// Whether a running flow receives content signals. Without one nothing is scanned.
    pub fn has_content_flow(&self, flow_limit: usize) -> bool {
        self.running_flows(flow_limit).any(Flow::receives_content)
    }

    /// Turns scanning on or off. Turning it on adds the Content Analysis flow unless it's already
    /// there or another flow receives content signals. Returns `false`, having changed nothing,
    /// when there's no room for it.
    pub fn set_content_scanning(&mut self, enabled: bool, flow_limit: usize) -> bool {
        let is_ready = !enabled
            || self.has_content_flow(flow_limit)
            || self.add_flow(CONTENT_FLOW, flow_limit, Flow::content);
        if is_ready {
            self.content_analysis.enabled = enabled;
        }
        is_ready
    }

    /// Turns the backup image check on or off. Turning it on sends what it reports to the first
    /// running flow that receives content, unless one receives it already.
    pub fn set_image_backup(&mut self, enabled: bool, flow_limit: usize) {
        self.content_analysis.image_backup = enabled;
        if !enabled
            || self
                .running_flows(flow_limit)
                .any(Flow::receives_image_backup)
        {
            return;
        }
        let receiver = self
            .running_flows(flow_limit)
            .find(|flow| flow.receives_content())
            .map(|flow| flow.id.clone());
        if let Some(id) = receiver {
            self.send_image_backup_to(&id);
        }
    }

    /// Sends what the backup image check reports to one flow, and no longer to others that listed
    /// it by name.
    pub fn send_image_backup_to(&mut self, flow_id: &str) {
        for flow in &mut self.flows {
            let kinds = &mut flow.listens.kinds;
            kinds.retain(|kind| IMAGE_KINDS.iter().all(|backup| backup.kind != kind));
            if flow.id == flow_id && !flow.listens.sources.contains(&Source::Content) {
                kinds.extend(IMAGE_KINDS.map(|backup| backup.kind.to_owned()));
            }
        }
    }
}
