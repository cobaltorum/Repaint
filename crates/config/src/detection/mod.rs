//! AI Auto Moderation: what's checked, what counts, and what the server does about it.

mod evaluate;
mod plan;

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use repaint_text::{MatchOptions, Pattern, parse_duration};
use serde::Serialize;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::{
    actions::{MAX_MUTE_DURATION, MIN_MUTE_DURATION, Plain, at, duration_within, is_unique_by},
    custom_commands::{expression, step_id},
    dictionaries::dictionary_ids,
    expressions::{self, Expression, ExpressionError, Type},
    guild::{Plugins, Webhook},
    rules::{
        Issues, PathPart, Rule, Settings, any_of, boolean, choices, id, ids, int, list, number,
        record, settings, switch, text, variants,
    },
    tiers::Limit,
};
pub use evaluate::{
    Arrivals, CaseChange, Closing, Decision, Evaluation, Input, KnownKind, MAX_ROUTE_HOPS,
    MemberFacts, Mode, OpenCase, PlannedAction, Queue, Score, SignalContext, SignalFacts, Subject,
    WeightedSignal, action_params, evaluate, member_values, plan_verdict, sort_arrivals,
};
pub use plan::{
    Analysis, CASE_VARIABLES, MEMBER_VARIABLES, Place, PlannedStep, Route, SCAN_VARIABLES,
    SIGNAL_VARIABLES, StepsOutcome, run_steps,
};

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
        pub alt_patterns: Vec<AltPattern> = alt_patterns(),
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
        pub flows: Vec<Flow> = flows(),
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

// Which parts of members' profiles are read.

settings! {
    pub struct AccountContent {
        pub surfaces: AccountSurfaces = AccountSurfaces::rule().filled(),
        /// The most of the scans and the queue that profiles take, in percent.
        pub scan_share_percent: i64 = int().between(1, 50).default(25),
        /// How long a name stays in a member's history.
        pub history_days: i64 = int().between(1, 365).default(90),
        /// Whether an identical image seen again within the hour reuses its answer.
        pub reuse_images: bool = switch(false),
    }

    pub struct AccountSurfaces {
        pub username: bool = switch(false),
        pub display_name: bool = switch(false),
        pub nickname: bool = switch(false),
        pub avatar: bool = switch(false),
        pub server_avatar: bool = switch(false),
        /// Covers a member's own decoration and their server one.
        pub avatar_decoration: bool = switch(false),
        pub banner: bool = switch(false),
        pub server_banner: bool = switch(false),
        pub server_tag: bool = switch(false),
        pub custom_status: bool = switch(false),
    }
}

// Patterns that find linked accounts in messages, such as a verification bot saying that one
// account is an alt of another.

settings! {
    pub struct AltPattern {
        /// Kept with the links it finds.
        pub id: String = text().pattern(r"^[a-z0-9][a-z0-9_-]{0,31}$"),
        pub name: String = text().trim().at_least(1).at_most(80),
        /// Groups named `main` and `alt` say which account is which.
        pub pattern: String = text().at_least(1).at_most(1_024),
        /// The bots, webhooks or moderators whose messages it reads.
        pub senders: Vec<String> = ids()
            .at_least(1)
            .or("Name who sends the messages it reads.")
            .at_most(25),
        /// The only channel it reads, with its threads.
        pub channel_id: Option<String> = id().or_null(),
        pub enabled: bool = switch(true),
    }
}

fn alt_patterns() -> Rule {
    list(AltPattern::rule())
        .at_most(20)
        .refine(
            |patterns| is_unique_by(patterns, "id"),
            "Give every alt pattern its own ID.",
        )
        .or_empty()
}

/// Finds a pattern that can't run. It's checked when settings are saved, so saved ones always load.
pub fn find_alt_pattern_problem(patterns: &[AltPattern]) -> Option<String> {
    let broken = patterns
        .iter()
        .find(|found| Pattern::new(&found.pattern, MatchOptions::default()).is_err())?;
    Some(format!(
        "The alt pattern \"{}\" isn't a regular expression Repaint can run. Look-arounds and backreferences aren't supported, and very large expressions are refused.",
        broken.name
    ))
}

// Content Analysis: which messages are scanned, and what they're checked for.

/// The ID of the flow that's added when scanning is turned on.
pub const CONTENT_FLOW: &str = "content";

/// The ID and name of the built-in check for blocked terms, which custom signals can't take.
pub const RESERVED_NAME: (&str, &str) = ("filter_bypass", "filter bypass");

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
                |id| id != RESERVED_NAME.0,
                "That ID belongs to a built-in signal.",
            ),
        /// The name moderators see.
        pub name: String = text().trim().at_least(1).at_most(80).refine(
            |name| comparable(name) != RESERVED_NAME.1,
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

impl Detection {
    /// Gets the custom signals that the plan has room for and that are on.
    fn enabled_signals(&self, limit: usize) -> impl Iterator<Item = &CustomSignal> {
        let signals = self.content_analysis.custom_signals.iter().take(limit);
        signals.filter(|signal| signal.enabled)
    }

    /// Gets the custom signals every message is checked for.
    pub fn message_signals(&self, limit: usize) -> Vec<CustomSignal> {
        let signals = self
            .enabled_signals(limit)
            .filter(|it| !it.only_when_asked && it.reads != Reads::Accounts);
        signals.cloned().collect()
    }

    /// Gets the custom signals profiles are checked for.
    pub fn account_signals(&self, limit: usize) -> Vec<CustomSignal> {
        let signals = self
            .enabled_signals(limit)
            .filter(|it| !it.only_when_asked && it.reads != Reads::Messages);
        signals.cloned().collect()
    }

    /// Gets the custom signal a flow asks about. Questions are about messages.
    pub fn askable_signal(&self, id: &str, limit: usize) -> Option<&CustomSignal> {
        self.enabled_signals(limit)
            .find(|signal| signal.id == id && signal.reads != Reads::Accounts)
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

// Flows: which signals each listens to, when it opens cases, and what it does with them.

/// The most flows a signal or case can be passed along.
pub const MAX_ROUTES: usize = 3;

settings! {
    pub struct Flow {
        /// Cases keep it, so changing it starts the flow over.
        pub id: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_-]{0,31}$")
            .or("Use up to 32 lowercase letters, digits, - or _."),
        /// The name shown on cases.
        pub name: String = text().trim().at_least(1).at_most(80),
        pub enabled: bool = switch(true),
        pub listens: Listens = Listens::rule().filled(),
        pub case_subject: CaseSubject = CaseSubject::rule().default(CaseSubject::Member),
        /// The score a case needs to open.
        pub threshold: i64 = int().between(1, 10_000).default(100),
        /// The weight from which one signal is enough to open a case, however few kinds count.
        pub strong_weight: i64 = int().between(1, 1_000).default(60),
        /// How many different kinds open a case without a strong signal.
        pub min_kinds: i64 = int().between(1, 10).default(2),
        /// How much the score must rise for another alert.
        pub band_width: i64 = int().between(1, 10_000).default(50),
        /// What runs as a signal arrives, before it counts.
        pub on_signal: Vec<FlowStep> = flow_steps(),
        pub on_review: ReviewSteps = ReviewSteps::rule().filled(),
        /// From the lowest score to the highest. A score below them all waits for review.
        pub levels: Vec<Level> = list(Level::rule()).at_most(10).or_empty(),
        pub safety: Safety = Safety::rule().filled(),
        pub overflow: Overflow = Overflow::rule().default(Overflow::Refuse),
    }
    check check_flow;

    /// The signals a flow receives: all from these sources, and these kinds.
    pub struct Listens {
        pub sources: Vec<Source> = list(Source::rule()).at_most(4).or_empty(),
        pub kinds: Vec<String> = list(kind_name()).at_most(100).or_empty(),
    }

    /// What runs when a moderator gives a verdict. It can only notify and log.
    pub struct ReviewSteps {
        pub confirmed: Vec<FlowStep> = flow_steps(),
        pub false_positive: Vec<FlowStep> = flow_steps(),
    }

    /// What a flow does once a case's score is high enough.
    pub struct Level {
        /// The lowest score it's for.
        pub min_score: i64 = int().between(1, 100_000),
        pub review: Review = Review::rule().default(Review::Manual),
        /// Run once, when a case first reaches the level.
        pub steps: Vec<FlowStep> = flow_steps(),
    }

    /// What it takes to act without a moderator.
    pub struct Safety {
        /// The lowest confidence that justifies an automatic action.
        pub min_action_confidence: f64 = number().between(0, 1).default(0.5),
        /// Whether a fallback model's results can justify one.
        pub act_on_fallback: bool = switch(false),
    }
}

choices! {
    pub enum CaseSubject {
        /// A message's signals gather in a case about its author.
        Member = "member",
        /// Each message has a case of its own.
        Signal = "signal",
    }

    pub enum Review {
        /// The level acts and closes the case by itself.
        Automatic = "automatic",
        /// The level waits for a moderator.
        Manual = "manual",
    }

    /// What happens to a new case while the server has as many open cases as it can.
    pub enum Overflow {
        Refuse = "refuse",
        ExpireOldest = "expire_oldest",
        CloseAutomatically = "close_automatically",
    }
}

impl Flow {
    /// A flow that Repaint sets up itself.
    fn built_in(settings: Value) -> Self {
        match Self::read(settings) {
            Ok(flow) => flow,
            Err(issues) => panic!("a built-in flow should pass: {issues:?}"),
        }
    }

    pub fn listens_to(&self, source: Source, kind: &str) -> bool {
        // A moderator's flag only reaches the flow they chose, which is told of it directly.
        kind != MODERATOR_FLAG.kind
            && (self.listens.sources.contains(&source)
                || self.listens.kinds.iter().any(|listed| listed == kind))
    }

    /// Whether it lists a kind that starts with `prefix`.
    fn listens_to_any(&self, prefix: &str) -> bool {
        self.listens
            .kinds
            .iter()
            .any(|kind| kind.starts_with(prefix))
    }
}

fn flows() -> Rule {
    list(Flow::rule())
        .at_most(Limit::DetectionFlows.ceiling() as usize)
        .refine(
            |flows| is_unique_by(flows, "id"),
            "Give every flow its own ID.",
        )
        .check(|flows: &Vec<Flow>, issues| check_routes(flows, issues))
        .or_empty()
}

fn check_flow(flow: &Flow, issues: &mut Issues) {
    if flow.listens.sources.is_empty() && flow.listens.kinds.is_empty() {
        issues.add(at!["listens"], "Choose at least one source or signal kind.");
    }

    for issue in flow.analyze().issues {
        issues.add(issue.path, issue.message);
    }

    let mut previous = 0;

    for (index, level) in flow.levels.iter().enumerate() {
        let path = at!["levels", index, "min_score"];
        if level.min_score < flow.threshold {
            issues.add(path, "A level can't start below the flow's threshold.");
        } else if level.min_score <= previous {
            issues.add(path, "List levels from the lowest score to the highest.");
        }
        previous = level.min_score;
    }
}

/// Where a Route step is, and the flow it moves to.
struct Found {
    path: Vec<PathPart>,
    from: usize,
    to: String,
    place: Place,
}

/// Checks that no route leads nowhere, runs in a circle, or splits one case into several.
fn check_routes(flows: &[Flow], issues: &mut Issues) {
    let routes: Vec<Found> = flows
        .iter()
        .enumerate()
        .flat_map(|(from, flow)| {
            flow.analyze().routes.into_iter().map(move |route| Found {
                path: [&at![from][..], &route.path, &at!["flow"]].concat(),
                from,
                to: route.flow,
                place: route.place,
            })
        })
        .collect();

    let by_id: HashMap<&str, usize> = flows
        .iter()
        .enumerate()
        .map(|(index, flow)| (flow.id.as_str(), index))
        .collect();

    let problems = issues.len();

    for route in &routes {
        let from = &flows[route.from];
        let Some(target) = by_id.get(route.to.as_str()).map(|index| &flows[*index]) else {
            issues.add(&route.path[..], "There's no such flow.");
            continue;
        };

        if target.id == from.id {
            issues.add(&route.path[..], "A flow can't route to itself.");
        } else if route.place == Place::Level && target.case_subject != from.case_subject {
            issues.add(
                &route.path[..],
                format!(
                    "A case can only move to a flow that gathers cases the same way, and \"{}\" doesn't.",
                    target.name
                ),
            );
        }
    }

    if issues.len() > problems {
        return;
    }

    let mut onwards: HashMap<&str, Vec<&str>> = HashMap::new();
    for route in &routes {
        // Of flows that share an ID, routes lead to the last one.
        if by_id[flows[route.from].id.as_str()] != route.from {
            continue;
        }
        let targets = onwards.entry(&flows[route.from].id).or_default();
        targets.push(&route.to);
    }

    let mut lengths = HashMap::new();

    for route in &routes {
        let mut seen = HashSet::from([flows[route.from].id.as_str()]);
        match longest_route(&onwards, &mut lengths, &route.to, &mut seen) {
            None => issues.add(
                &route.path[..],
                "Routes can't lead back to a flow they came from.",
            ),
            Some(length) if length + 1 > MAX_ROUTES => issues.add(
                &route.path[..],
                format!("Routes can pass a signal along at most {MAX_ROUTES} times."),
            ),
            Some(_) => {}
        }
    }
}

/// The most routes in a row from a flow, or nothing when they lead back to one already passed.
fn longest_route<'f>(
    onwards: &HashMap<&'f str, Vec<&'f str>>,
    lengths: &mut HashMap<&'f str, usize>,
    id: &'f str,
    seen: &mut HashSet<&'f str>,
) -> Option<usize> {
    if seen.contains(id) {
        return None;
    }
    if let Some(length) = lengths.get(id) {
        return Some(*length);
    }

    seen.insert(id);
    let mut longest = 0;
    for next in onwards.get(id).into_iter().flatten() {
        longest = longest.max(longest_route(onwards, lengths, next, seen)? + 1);
    }

    seen.remove(id);
    lengths.insert(id, longest);

    Some(longest)
}

// The kinds of signal Repaint sends itself, and how each counts unless a server changes it.

choices! {
    /// Where a signal comes from.
    pub enum Source {
        /// Content Analysis.
        Content,
        /// Risk Analysis.
        Risk,
        /// A member's report, or a moderator's flag.
        Report,
        /// Another app, through the Plugin API.
        Plugin,
    }

    /// What a signal or case is about.
    pub enum SubjectKind {
        Member,
        Message,
        Channel,
        Server,
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SignalKind {
    pub kind: &'static str,
    /// The only source that can send it.
    pub source: Source,
    /// The name people see.
    pub label: &'static str,
    pub subjects: &'static [SubjectKind],
    /// What one signal adds to a score.
    pub weight: i64,
    /// How long one counts, in milliseconds.
    #[serde(rename = "expiresAfterMs")]
    pub expires_after: i64,
}

const HOUR: i64 = 3_600_000;

const fn content(
    kind: &'static str,
    label: &'static str,
    subjects: &'static [SubjectKind],
) -> SignalKind {
    SignalKind {
        kind,
        source: Source::Content,
        label,
        subjects,
        weight: 100,
        expires_after: 24 * HOUR,
    }
}

/// What OpenAI finds while it stands in for Jev. It only knows its own categories, so its results
/// can't count as custom signals.
pub const MODERATION_FALLBACK: SignalKind = content(
    "repaint.content.openai",
    "OpenAI moderation, while Jev is unavailable",
    &[SubjectKind::Message, SubjectKind::Member],
);

/// A blocked term spelled to get past a word filter.
pub const FILTER_BYPASS: SignalKind = content(
    "repaint.content.filter_bypass",
    "Filter bypass",
    &[SubjectKind::Message, SubjectKind::Member],
);

/// What OpenAI sees in an image that Jev couldn't check.
pub const IMAGE_BACKUP: SignalKind = content(
    "repaint.content.image_backup",
    "Backup image check",
    &[SubjectKind::Message],
);

/// An image that neither could check.
pub const IMAGE_UNCHECKED: SignalKind = content(
    "repaint.content.image_unchecked",
    "Image that couldn't be checked",
    &[SubjectKind::Message],
);

/// Content Analysis's own kinds, besides a server's custom signals.
pub const CONTENT_KINDS: [SignalKind; 4] = [
    MODERATION_FALLBACK,
    FILTER_BYPASS,
    IMAGE_BACKUP,
    IMAGE_UNCHECKED,
];

/// A member's report of a message.
pub const MESSAGE_REPORT: SignalKind = SignalKind {
    kind: "repaint.report.message",
    source: Source::Report,
    label: "Member reports",
    subjects: &[SubjectKind::Message],
    weight: 40,
    expires_after: 24 * HOUR,
};

/// A moderator's flag. It only reaches the flow they choose, where its case waits for review.
pub const MODERATOR_FLAG: SignalKind = SignalKind {
    kind: "repaint.report.moderator_flag",
    source: Source::Report,
    label: "Moderator's flag",
    subjects: &[SubjectKind::Member, SubjectKind::Message],
    weight: 100,
    expires_after: 7 * 24 * HOUR,
};

pub const REPORT_KINDS: [SignalKind; 2] = [MESSAGE_REPORT, MODERATOR_FLAG];

macro_rules! risk_kinds {
    ($($check:ident: $label:literal, $subject:ident, $weight:literal, $hours:literal;)*) => {
        /// Risk Analysis's kinds, in the order the settings list them.
        pub const RISK_KINDS: &[(RiskCheck, SignalKind)] = &[$((
            RiskCheck::$check,
            SignalKind {
                kind: RiskCheck::$check.kind(),
                source: Source::Risk,
                label: $label,
                subjects: &[SubjectKind::$subject],
                weight: $weight,
                expires_after: $hours * HOUR,
            },
        ),)*];
    };
}

risk_kinds! {
    YoungAccount: "Young account", Member, 25, 24;
    BannedName: "Name like a banned member", Member, 40, 24;
    QuickReturn: "Back soon after a kick or ban", Member, 30, 24;
    LinkedBanned: "Linked to a banned account", Member, 80, 168;
    JoinWave: "Join wave", Server, 60, 1;
    CopyPaste: "Copied messages from new members", Member, 60, 24;
    MassMention: "Mass mention", Message, 40, 24;
    ChannelSpike: "Channel spike", Channel, 40, 1;
    FlagSurge: "Flag surge", Channel, 60, 1;
    HostileChannel: "Channel turning hostile", Channel, 40, 1;
    NameRule: "Name filter match", Member, 40, 24;
    JoinScreen: "Join protection catch", Member, 25, 24;
}

/// The kind of a custom signal's results.
pub fn custom_kind(id: &str) -> String {
    format!("{CUSTOM_KIND_PREFIX}{id}")
}

// Risk Analysis: checks that need no AI, such as young accounts and waves of joins.

/// The ID of the flow that's added when a check is turned on.
pub const RISK_FLOW: &str = "risk";

/// What the kind of every check starts with.
const KIND_PREFIX: &str = "repaint.risk.";

/// A whole number within limits, and what it starts as.
fn whole(least: i64, most: i64, initial: i64) -> Rule {
    int().between(least, most).default(initial)
}

/// Declares the checks' settings and a name for each.
macro_rules! checks {
    ($($check:ident = $field:ident: $settings:ident,)*) => {
        settings! {
            pub struct RiskAnalysis {
                /// How long a check waits before it tells of the same subject again.
                pub cooldown_minutes: i64 = whole(1, 1_440, 10),
                $(pub $field: $settings = $settings::rule().filled(),)*
                pub peaks: Peaks = Peaks::rule().filled(),
            }
        }

        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum RiskCheck { $($check,)* }

        impl RiskCheck {
            pub const ALL: &[Self] = &[$(Self::$check,)*];

            /// What its settings are under.
            pub fn name(self) -> &'static str {
                match self { $(Self::$check => stringify!($field),)* }
            }

            /// The kind of its signals.
            pub const fn kind(self) -> &'static str {
                match self {
                    $(Self::$check => concat!("repaint.risk.", stringify!($field)),)*
                }
            }
        }

        impl RiskAnalysis {
            pub fn is_on(&self, check: RiskCheck) -> bool {
                match check { $(RiskCheck::$check => self.$field.enabled,)* }
            }

            fn set(&mut self, check: RiskCheck, enabled: bool) {
                match check { $(RiskCheck::$check => self.$field.enabled = enabled,)* }
            }
        }
    };
}

checks! {
    YoungAccount = young_account: YoungAccount,
    BannedName = banned_name: BannedName,
    QuickReturn = quick_return: QuickReturn,
    LinkedBanned = linked_banned: Check,
    JoinWave = join_wave: JoinWave,
    CopyPaste = copy_paste: CopyPaste,
    MassMention = mass_mention: MassMention,
    ChannelSpike = channel_spike: ChannelSpike,
    FlagSurge = flag_surge: FlagSurge,
    HostileChannel = hostile_channel: HostileChannel,
    NameRule = name_rule: Check,
    JoinScreen = join_screen: Check,
}

settings! {
    /// A check with nothing to set.
    pub struct Check {
        pub enabled: bool = switch(false),
    }

    pub struct YoungAccount {
        pub enabled: bool = switch(false),
        pub younger_than_days: i64 = whole(1, 365, 14),
    }

    pub struct BannedName {
        pub enabled: bool = switch(false),
        /// How alike a name must be to a banned member's.
        pub alike_percent: i64 = whole(50, 100, 80),
        /// How long a banned member's names are kept and compared.
        pub banned_within_days: i64 = whole(1, 90, 30),
        pub compare_avatars: bool = switch(false),
        pub avatar_alike_percent: i64 = whole(80, 100, 90),
        /// How sure a signal is when only the avatar is alike.
        pub avatar_alone_percent: i64 = whole(1, 100, 45),
    }

    pub struct QuickReturn {
        pub enabled: bool = switch(false),
        /// How soon after a kick or a lifted ban a join counts.
        pub within_days: i64 = whole(1, 90, 7),
    }

    pub struct JoinWave {
        pub enabled: bool = switch(false),
        pub joins: i64 = whole(2, 1_000, 10),
        pub within_seconds: i64 = whole(5, 3_600, 60),
    }

    pub struct CopyPaste {
        pub enabled: bool = switch(false),
        /// How many new members must post nearly the same message.
        pub members: i64 = whole(2, 20, 3),
        pub joined_within_hours: i64 = whole(1, 168, 24),
    }

    pub struct MassMention {
        pub enabled: bool = switch(false),
        /// How many members and roles one message must mention.
        pub mentions: i64 = whole(2, 100, 8),
    }

    pub struct ChannelSpike {
        pub enabled: bool = switch(false),
        /// The fewest messages a minute that can be a spike.
        pub messages_per_minute: i64 = whole(5, 1_000, 20),
        /// How many times busier than usual the channel must be.
        pub times_usual: i64 = whole(2, 100, 4),
    }

    pub struct FlagSurge {
        pub enabled: bool = switch(false),
        pub signals: i64 = whole(2, 1_000, 5),
        pub within_minutes: i64 = whole(1, 60, 5),
    }

    pub struct HostileChannel {
        pub enabled: bool = switch(false),
        /// The mean of OpenAI's scores that makes a channel hostile, from 0 to 1.
        pub mean_score: f64 = number().least(0.05).most(1.0).default(0.4),
        /// How many messages the mean is taken over.
        pub messages: i64 = whole(5, 200, 20),
        /// The most messages sampled for it each minute.
        pub samples_per_minute: i64 = whole(1, 20, 20),
    }

    /// Where a channel spike, a flag surge or a wave of joins is posted while it lasts.
    pub struct Peaks {
        pub webhook: Option<Webhook> = Webhook::rule().or_null(),
        pub mention_roles: Vec<String> = ids().at_most(10).or_empty(),
        /// How soon the same peak can be posted again.
        pub repeat_after_minutes: i64 = whole(1, 1_440, 10),
    }
}

impl RiskCheck {
    /// The check that sends a kind of signal.
    pub fn from_kind(kind: &str) -> Option<Self> {
        let name = kind.strip_prefix(KIND_PREFIX)?;
        Self::ALL.iter().copied().find(|check| check.name() == name)
    }
}

impl Flow {
    /// The flow that's added when a check is turned on. The server can change it from then on. It
    /// opens a case at 60, since most checks weigh little: one strong check or two weaker ones.
    pub fn risk() -> Self {
        Self::built_in(serde_json::json!({
            "id": RISK_FLOW,
            "name": "Risk Analysis",
            "listens": { "sources": [Source::Risk] },
            "threshold": 60,
            "overflow": "expire_oldest",
            "levels": [{
                "min_score": 60,
                "review": "manual",
                "steps": [{ "type": "Notify" }, { "type": "Log" }],
            }],
        }))
    }
}

impl Detection {
    /// Turns a check on or off. Turning one on adds the Risk Analysis flow unless it's already
    /// there or another flow receives risk signals. Returns `false`, having changed nothing, when
    /// there's no room for it.
    pub fn set_risk_check(&mut self, check: RiskCheck, enabled: bool, flow_limit: usize) -> bool {
        let has_flow = self.running_flows(flow_limit).any(|flow| {
            flow.listens.sources.contains(&Source::Risk) || flow.listens_to_any(KIND_PREFIX)
        });
        let is_ready = !enabled || has_flow || self.add_flow(RISK_FLOW, flow_limit, Flow::risk);
        if is_ready {
            self.risk_analysis.set(check, enabled);
        }
        is_ready
    }

    /// Whether a check's signals would reach anything. Nothing is gathered for one that wouldn't.
    pub fn hears(&self, check: RiskCheck, flow_limit: usize) -> bool {
        self.enabled
            && self.risk_analysis.is_on(check)
            && self
                .running_flows(flow_limit)
                .any(|flow| flow.listens_to(Source::Risk, check.kind()))
    }
}

// Conditions on who wrote a message and where, which are checked before anything is sent to Jev.

/// A condition that has to hold for something to be scanned. Empty always scans it.
fn scan_condition() -> Rule {
    text()
        .trim()
        .at_most(expressions::MAX_LENGTH)
        .check(|condition: &String, issues| check(condition, issues))
        .default("")
}

pub fn compile_scan_condition(condition: &str) -> Result<Expression, ExpressionError> {
    let resolve = |name: &str| {
        let definition = SCAN_VARIABLES.get(name)?;
        Some(Type::of_variable(definition))
    };
    Expression::compile(condition, resolve)
}

fn check(condition: &str, issues: &mut Issues) {
    if condition.is_empty() {
        return;
    }
    if let Err(error) = compile_scan_condition(condition) {
        issues.add([], error.message);
    }
}

// The steps of a flow. They're a smaller set than custom commands have: without waits, prompts or
// loops, running them never takes more work than there are steps.

/// The most steps one flow can have, counting nested ones.
pub const MAX_FLOW_STEPS: usize = 100;

/// How many levels deep a flow's steps can be inside each other.
pub const MAX_FLOW_DEPTH: usize = 8;

variants! {
    pub enum FlowStep {
        If(FlowIf),
        Switch(FlowSwitch),
        SetVariable(SetFlowVariable),
        /// Ends the steps it's in, and those around them.
        Stop(Plain),
        /// Keeps the signal that arrived from counting in this flow.
        Ignore(Plain),
        /// Closes the case, doing nothing to the member.
        Close(Plain),
        /// Leaves the case to a moderator, marked and with a new alert.
        Escalate(Plain),
        Route(RouteTo),
        /// Deletes the messages the case is about.
        DeleteContent(Plain),
        Infraction(PunishMember),
        /// Posts or updates the case's alert.
        Notify(Plain),
        /// Writes the case to the detection log.
        Log(Plain),
        AskJev(AskJev),
    }
}

choices! {
    pub enum FlowPunishment {
        Warn,
        Mute,
        Kick,
        Ban,
    }
}

settings! {
    pub struct FlowIf {
        pub condition: String = expression(),
        pub then: Vec<FlowStep> = flow_steps(),
        pub r#else: Vec<FlowStep> = flow_steps(),
    }

    pub struct FlowSwitch {
        pub value: String = expression(),
        pub cases: Vec<FlowCase> = list(FlowCase::rule())
            .at_least(1)
            .or("Add at least one case.")
            .at_most(25),
        pub default: Vec<FlowStep> = flow_steps(),
    }

    pub struct FlowCase {
        pub values: Vec<Value> = list(any_of(vec![text().at_most(200), number(), boolean()]))
            .at_least(1)
            .or("Add at least one value.")
            .at_most(25),
        pub steps: Vec<FlowStep> = flow_steps(),
    }

    /// Keeps a value as `vars.<name>`.
    pub struct SetFlowVariable {
        pub name: String = step_id(),
        pub value: String = expression(),
    }

    /// Moves the signal or the case to another flow.
    pub struct RouteTo {
        pub flow: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_-]{0,31}$")
            .or("Choose a flow."),
    }

    pub struct PunishMember {
        pub action: FlowPunishment = FlowPunishment::rule(),
        /// How long it lasts, such as `1h`. Mutes need one.
        pub duration: Option<String> = text().trim().at_most(50).or_null(),
        /// Without one, the flow's default is used.
        pub reason: Option<String> = text().trim().at_least(1).at_most(1_024).or_null(),
    }
    check check_punishment;

    /// Asks Jev about the case's flagged messages and its member's recent ones, once for each case
    /// and signal. What Jev finds arrives as a signal that asks nothing more.
    pub struct AskJev {
        /// The custom signal to ask.
        pub signal: String = text()
            .pattern(r"^[a-z0-9][a-z0-9_]{0,31}$")
            .or("Choose a custom signal."),
        /// The most messages asked about.
        pub messages: i64 = int().between(1, 20).default(10),
    }
}

fn flow_steps() -> Rule {
    list(FlowStep::rule()).at_most(MAX_FLOW_STEPS).or_empty()
}

fn check_punishment(step: &PunishMember, issues: &mut Issues) {
    let problem = match (step.action, step.duration.as_deref()) {
        (FlowPunishment::Kick, Some(_)) => "A kick can't have a duration.",
        (FlowPunishment::Mute, None) => "A mute needs a duration.",
        (_, None) => return,
        (action, Some(duration)) => match parse_duration(duration) {
            Some(duration) if duration > 0.0 => {
                let can_mute =
                    duration >= MIN_MUTE_DURATION as f64 && duration <= MAX_MUTE_DURATION as f64;
                if action != FlowPunishment::Mute || can_mute {
                    return;
                }
                "A mute lasts from 1 minute to 28 days."
            }
            _ => "Use a duration such as 1h or 7d.",
        },
    };

    issues.add(at!["duration"], problem);
}

impl FlowStep {
    /// Whether it does something about a case, rather than deciding what to do.
    pub fn is_action(&self) -> bool {
        matches!(
            self,
            Self::DeleteContent(_)
                | Self::Infraction(_)
                | Self::Notify(_)
                | Self::Log(_)
                | Self::AskJev(_)
        )
    }

    /// The lists of steps inside this one, and where in it each is.
    pub fn branches(&self) -> Vec<(Vec<PathPart>, &[FlowStep])> {
        match self {
            Self::If(step) => vec![
                (at!["then"].into(), &step.then),
                (at!["else"].into(), &step.r#else),
            ],
            Self::Switch(step) => {
                let cases = step.cases.iter().enumerate();
                cases
                    .map(|(index, case)| (at!["cases", index, "steps"].into(), &case.steps[..]))
                    .chain([(at!["default"].into(), &step.default[..])])
                    .collect()
            }
            _ => Vec::new(),
        }
    }
}
