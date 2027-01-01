//! Decides what a flow does about the signals it receives. Nothing here stores or changes
//! anything, so the dashboard's simulator gets the same answers as the real thing.

use std::collections::HashSet;

use indexmap::IndexSet;
use repaint_responses::Object;
use repaint_text::parse_duration;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use super::{
    Analysis, CONTENT_KINDS, CUSTOM_KIND_PREFIX, CaseSubject, CustomSignal, Detection,
    FILTER_BYPASS, Flow, FlowStep, IMAGE_BACKUP, IMAGE_UNCHECKED, Level, MESSAGE_REPORT,
    MODERATOR_FLAG, Overflow, PlannedStep, REPORT_KINDS, RISK_KINDS, Review, RiskCheck, SignalKind,
    Source, StepsOutcome, SubjectKind, custom_kind, run_steps,
};
use crate::{
    expressions::Outside,
    guild::PluginApp,
    rules::json_number,
    tiers::{Limit, ServerLimits},
};

const DAY: i64 = 86_400_000;
const HOUR: f64 = 3_600_000.0;

/// When Discord's IDs start counting, in milliseconds.
const DISCORD_EPOCH: u128 = 1_420_070_400_000;

/// How many times a signal can be passed on from flow to flow.
pub const MAX_ROUTE_HOPS: i32 = 3;

// What was known about a signal when it was sent.

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberFacts {
    pub is_member: Option<bool>,
    /// In milliseconds.
    pub joined_at: Option<i64>,
    pub role_ids: Option<Vec<String>>,
    /// How many of their infractions hadn't expired.
    pub active_infractions: Option<i64>,
}

/// What conditions can read about a signal. What's missing couldn't be looked up.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalFacts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<MemberFacts>,
    /// `Some(None)` for a channel that's in no category.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub category_id: Option<Option<String>>,
}

/// Tells a field that's null from one that's missing.
fn present<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(value).map(Some)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalContext {
    pub member_id: Option<String>,
    pub channel_id: Option<String>,
    /// In milliseconds.
    pub observed_at: i64,
    pub facts: Option<SignalFacts>,
}

/// The `member.` variables, as far as they're known.
pub fn member_values(member_id: Option<&str>, facts: Option<&MemberFacts>, at: i64) -> Object {
    let mut values = Object::new();
    let id = member_id.filter(|id| (17..=20).contains(&id.len()));
    let Some(id) = id.and_then(|id| id.parse::<u128>().ok()) else {
        return values;
    };

    let hours_since = |from: f64| json_number(((at as f64 - from) / HOUR).max(0.0));

    let created = ((id >> 22) + DISCORD_EPOCH) as f64;
    values.insert("member.account_age_hours".into(), hours_since(created));
    let Some(facts) = facts else {
        return values;
    };

    if let Some(is_member) = facts.is_member {
        values.insert("member.is_member".into(), is_member.into());
    }

    if let Some(joined) = facts.joined_at {
        values.insert("member.joined_hours".into(), hours_since(joined as f64));
    }

    if let Some(roles) = &facts.role_ids {
        values.insert("member.roles".into(), json!(roles));
    }

    if let Some(count) = facts.active_infractions {
        values.insert("member.active_infractions".into(), count.into());
    }

    values
}

// Signals and what they add up to.

/// A signal as a flow counts it. Times are in milliseconds.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeightedSignal {
    pub id: i32,
    pub kind: String,
    pub source: Source,
    pub confidence: f64,
    /// Whether a fallback model produced it.
    pub fallback: bool,
    pub expires_at: i64,
    /// Whether it answers a question that a flow asked.
    #[serde(default)]
    pub is_answer: bool,
    /// What it adds to the score, or 0 when it doesn't count.
    pub weight: i64,
    pub context: Option<SignalContext>,
}

impl WeightedSignal {
    fn counts(&self, now: i64) -> bool {
        self.weight > 0 && self.expires_at > now
    }

    fn observed_at(&self, now: i64) -> i64 {
        let context = self.context.as_ref();
        context.map_or(now, |context| context.observed_at)
    }

    /// The `signal.` and `member.` variables, as far as they're known.
    fn values(&self) -> Object {
        let mut values = Object::from_iter([
            ("signal.kind".to_owned(), json!(self.kind)),
            ("signal.source".to_owned(), json!(self.source)),
            ("signal.confidence".to_owned(), json_number(self.confidence)),
            ("signal.fallback".to_owned(), self.fallback.into()),
        ]);
        let Some(context) = &self.context else {
            return values;
        };

        let facts = context.facts.as_ref();
        let category = match &context.channel_id {
            None => Some(None),
            Some(_) => facts.and_then(|facts| facts.category_id.clone()),
        };
        let channel = context.channel_id.clone().unwrap_or_default();
        values.insert("signal.channel_id".into(), channel.into());

        if let Some(category) = category {
            let category = category.unwrap_or_default();
            values.insert("signal.category_id".into(), category.into());
        }

        let member = facts.and_then(|facts| facts.member.as_ref());
        let member_id = context.member_id.as_deref();
        values.extend(member_values(member_id, member, context.observed_at));

        values
    }
}

fn ids<'s>(signals: impl IntoIterator<Item = &'s WeightedSignal>) -> Vec<i32> {
    signals.into_iter().map(|signal| signal.id).collect()
}

/// What signals add up to.
#[derive(Debug, PartialEq, Eq)]
pub struct Score {
    pub score: i64,
    /// Whether it's enough to open a case.
    pub opens: bool,
    /// When the next signal stops counting.
    pub next_expiry: Option<i64>,
}

impl Flow {
    pub fn score(&self, signals: &[WeightedSignal], now: i64) -> Score {
        let counting = || signals.iter().filter(|signal| signal.counts(now));
        let score = counting().map(|signal| signal.weight).sum();
        let is_strong = counting().any(|signal| signal.weight >= self.strong_weight);
        let kinds: HashSet<_> = counting().map(|signal| &signal.kind).collect();
        let has_kinds = kinds.len() as i64 >= self.min_kinds;

        Score {
            score,
            opens: score >= self.threshold && (is_strong || has_kinds),
            next_expiry: counting().map(|signal| signal.expires_at).min(),
        }
    }

    /// Which alert a score is worth: 0 below the threshold, and one more for each band above it.
    pub fn band(&self, score: i64) -> i64 {
        if score < self.threshold {
            return 0;
        }
        1 + (score - self.threshold) / self.band_width
    }

    /// The signals sure enough to justify acting without a moderator.
    fn actionable(&self, signals: &[WeightedSignal], now: i64) -> Vec<WeightedSignal> {
        let safety = &self.safety;
        let signals = signals.iter().filter(|signal| {
            signal.counts(now)
                && signal.confidence >= safety.min_action_confidence
                && (safety.act_on_fallback || !signal.fallback)
        });
        signals.cloned().collect()
    }

    fn can_act(&self, level: &Level, signals: &[WeightedSignal], now: i64) -> bool {
        let scored = self.score(&self.actionable(signals, now), now);
        scored.opens && scored.score >= level.min_score
    }
}

/// What a case is about.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Subject {
    pub kind: SubjectKind,
    pub id: String,
    /// The member behind it, if there's one.
    pub member_id: Option<String>,
}

impl Subject {
    /// Whether both are about the same thing.
    pub fn is_same(&self, other: &Self) -> bool {
        self.kind == other.kind && self.id == other.id
    }
}

impl CaseSubject {
    /// What the case is about that a signal belongs in, from what the signal is about.
    pub fn of(self, signal: &Subject) -> Subject {
        let is_message = signal.kind == SubjectKind::Message;
        match &signal.member_id {
            Some(member) if is_message && self == Self::Member => Subject {
                kind: SubjectKind::Member,
                id: member.clone(),
                member_id: Some(member.clone()),
            },
            member => Subject {
                member_id: member
                    .clone()
                    .filter(|_| is_message || signal.kind == SubjectKind::Member),
                ..signal.clone()
            },
        }
    }
}

// What a flow's steps make of signals as they arrive.

/// What arrived, as indexes of the signals.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Arrivals {
    pub counted: Vec<usize>,
    pub ignored: Vec<usize>,
    /// Those to pass on, and the flow each goes to.
    pub routed: Vec<(usize, String)>,
    /// Whether a condition couldn't be read for a signal that counts.
    pub is_unread: bool,
}

pub fn sort_arrivals(
    steps: &[PlannedStep],
    signals: &[WeightedSignal],
    outside: &mut Outside<'_>,
) -> Arrivals {
    let mut arrivals = Arrivals::default();
    if steps.is_empty() {
        arrivals.counted = (0..signals.len()).collect();
        return arrivals;
    }

    for (index, signal) in signals.iter().enumerate() {
        let outcome = run_steps(steps, signal.values(), outside);
        if outcome.is_ignored {
            arrivals.ignored.push(index);
        } else if let Some(flow) = outcome.route {
            arrivals.routed.push((index, flow.to_owned()));
        } else {
            arrivals.counted.push(index);
            arrivals.is_unread |= !outcome.unread.is_empty();
        }
    }

    arrivals
}

// What happens to a case.

/// A case that's open already.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenCase {
    pub peak_score: i64,
    /// The highest band that was alerted.
    pub alerted_band: i64,
    /// The lowest score of the highest level that was decided.
    pub level_score: i64,
    /// A level that doesn't act by itself, since it couldn't read all that it asks about.
    pub held_level: Option<i64>,
    pub waits_for_review: bool,
    pub is_escalated: bool,
    /// The custom signals that Jev was asked about.
    pub asked: Vec<String>,
    pub signals: Vec<WeightedSignal>,
}

/// How full a server's list of open cases is.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub open_count: i64,
    pub limit: i64,
    pub has_open_case_of_flow: bool,
}

/// An action to take, or to propose to a moderator.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedAction {
    pub step: FlowStep,
    /// Where it was among the level's actions.
    pub position: usize,
    pub is_proposed: bool,
    /// The signals that it's about.
    pub signal_ids: Vec<i32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Automatic,
    Review,
    /// It would act by itself, but isn't sure enough.
    Held,
}

/// What a level decided.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub level_score: i64,
    pub mode: Mode,
    /// Whether what was proposed before is dropped.
    pub replaces_proposals: bool,
    /// Whether what was proposed before runs now, and for which signals.
    pub approved: Option<Vec<i32>>,
    pub actions: Vec<PlannedAction>,
    /// Whether a condition needed something nobody could tell.
    pub is_unread: bool,
    pub is_escalating: bool,
    pub is_closing: bool,
    /// The flow to move the case to.
    pub route: Option<String>,
}

/// Why a case closes as soon as it changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Closing {
    FlowPolicy,
    OverflowClosed,
    ClosedByStep,
}

/// What becomes of a case that the new signals join.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseChange {
    pub opens: bool,
    pub score: i64,
    pub peak_score: i64,
    pub band: i64,
    pub alerted_band: i64,
    /// A band that wasn't alerted before.
    pub alerts_band: Option<i64>,
    pub level_score: i64,
    pub held_level: Option<i64>,
    pub waits_for_review: bool,
    /// Whether a step escalates it for the first time.
    pub escalates: bool,
    pub route: Option<String>,
    pub next_expiry: Option<i64>,
    pub decision: Option<Decision>,
    pub closes: Option<Closing>,
    /// Whether the flow's oldest case expires to make room.
    pub expires_oldest: bool,
    pub is_queue_full: bool,
}

#[derive(Debug)]
pub enum Evaluation {
    Change(Box<CaseChange>),
    /// The signals don't open a case.
    None {
        score: i64,
    },
    /// The list of open cases is full.
    Refused {
        score: i64,
    },
}

/// What a flow decides from.
pub struct Input<'i> {
    pub flow: &'i Flow,
    /// The flow's own analysis.
    pub analysis: &'i Analysis,
    pub open_case: Option<&'i OpenCase>,
    /// The signals that arrived.
    pub arrived: &'i [WeightedSignal],
    pub queue: Queue,
    pub now: i64,
    /// Whether the case is a person's to close.
    pub must_wait: bool,
    /// Whether it opens however low the score is.
    pub must_open: bool,
}

/// Decides what happens to a flow's case about something once signals about it arrive.
pub fn evaluate(input: &Input<'_>, outside: &mut Outside<'_>) -> Evaluation {
    let Input {
        flow,
        open_case,
        arrived,
        now,
        ..
    } = *input;

    let attached = open_case.map_or(&[][..], |case| &case.signals);
    let signals: Vec<_> = attached.iter().chain(arrived).cloned().collect();
    let was_waiting = input.must_wait
        || open_case.is_some_and(|case| case.waits_for_review)
        || signals
            .iter()
            .any(|signal| signal.kind == MODERATOR_FLAG.kind);
    let scored = flow.score(&signals, now);
    let score = scored.score;

    // Levels read the signal and member of whatever was seen last.
    let latest = arrived.iter().max_by_key(|signal| signal.observed_at(now));
    let Some(latest) = latest.filter(|_| open_case.is_some() || scored.opens || input.must_open)
    else {
        return Evaluation::None { score };
    };

    let mut values = latest.values();
    values.extend(case_values(score, &signals, open_case.is_none(), now));
    let level = flow.levels.iter().enumerate().rev();
    let level = level
        .map(|(index, level)| (level, input.analysis.levels[index].as_slice()))
        .find(|(level, _)| score >= level.min_score);
    let deciding = Deciding {
        flow,
        signals: &signals,
        now,
        values,
    };

    let decision = level.and_then(|level| {
        // The answer to a question asks none of its own.
        let may_ask = arrived.iter().any(|signal| !signal.is_answer);
        deciding.decide(level, open_case, was_waiting, may_ask, outside)
    });

    let none = OpenCase::default();
    let before = open_case.unwrap_or(&none);
    let band = flow.band(score);
    let decided = decision.as_ref();
    let is_escalating = decided.is_some_and(|decision| decision.is_escalating);

    let is_automatic = decided.is_some_and(|decision| decision.mode == Mode::Automatic);
    let is_closing = decided.is_some_and(|decision| decision.is_closing);
    let unread = decided.filter(|decision| decision.is_unread);
    let mut change = CaseChange {
        opens: open_case.is_none(),
        score,
        peak_score: before.peak_score.max(score),
        band,
        alerted_band: before.alerted_band.max(band),
        alerts_band: (band > before.alerted_band).then_some(band),
        level_score: before
            .level_score
            .max(decided.map_or(0, |decision| decision.level_score)),
        held_level: unread
            .map(|decision| decision.level_score)
            .or(before.held_level),
        waits_for_review: was_waiting || is_escalating,
        escalates: is_escalating && !before.is_escalated,
        route: decided.and_then(|decision| decision.route.clone()),
        next_expiry: scored.next_expiry,
        closes: is_automatic.then_some(if is_closing {
            Closing::ClosedByStep
        } else {
            Closing::FlowPolicy
        }),
        decision,
        expires_oldest: false,
        is_queue_full: false,
    };

    let queue = &input.queue;

    // A case that's open already has its place, and one that closes at once needs none.
    if is_automatic || open_case.is_some() || queue.open_count < queue.limit {
        return Evaluation::Change(Box::new(change));
    }

    change.is_queue_full = true;

    match flow.overflow {
        // Expiring one case for each new one never grows a list that's over a lowered limit.
        Overflow::ExpireOldest if queue.has_open_case_of_flow => change.expires_oldest = true,
        // One that has to wait for a person is turned away rather than closed.
        Overflow::CloseAutomatically if !was_waiting => {
            change.route = None;
            change.decision = level.map(|level| deciding.decide_closing(level, outside));
            change.closes = Some(Closing::OverflowClosed);
        }
        _ => return Evaluation::Refused { score },
    }

    Evaluation::Change(Box::new(change))
}

/// The `case.` variables.
fn case_values(score: i64, signals: &[WeightedSignal], is_new: bool, now: i64) -> Object {
    let counting = || signals.iter().filter(|signal| signal.counts(now));
    let kinds: IndexSet<_> = counting().map(|signal| &signal.kind).collect();
    Object::from_iter([
        ("case.score".to_owned(), score.into()),
        ("case.signals".to_owned(), counting().count().into()),
        ("case.kinds".to_owned(), json!(kinds)),
        ("case.is_new".to_owned(), is_new.into()),
    ])
}

/// A level, and its steps.
type PlannedLevel<'l> = (&'l Level, &'l [PlannedStep]);

struct Deciding<'d> {
    flow: &'d Flow,
    signals: &'d [WeightedSignal],
    now: i64,
    values: Object,
}

impl Deciding<'_> {
    fn decide(
        &self,
        (level, steps): PlannedLevel<'_>,
        open_case: Option<&OpenCase>,
        must_wait: bool,
        may_ask: bool,
        outside: &mut Outside<'_>,
    ) -> Option<Decision> {
        let decided = open_case.map_or(0, |case| case.level_score);
        if level.min_score < decided {
            return None;
        }

        let is_automatic = level.review == Review::Automatic;
        let is_safe =
            !must_wait && is_automatic && self.flow.can_act(level, self.signals, self.now);

        // A level that was decided keeps what it proposed then, so its steps don't run again. One
        // that couldn't read something stays held, however sure later signals are.
        if level.min_score == decided {
            let is_held = open_case.is_some_and(|case| case.held_level == Some(decided));
            return (is_safe && !is_held).then(|| Decision {
                level_score: level.min_score,
                mode: Mode::Automatic,
                replaces_proposals: false,
                approved: Some(ids(&self.flow.actionable(self.signals, self.now))),
                actions: Vec::new(),
                is_unread: false,
                is_escalating: false,
                is_closing: false,
                route: None,
            });
        }

        let mut outcome = run_steps(steps, self.values.clone(), outside);
        let is_unread = !outcome.unread.is_empty();

        // Closing does nothing to the member, so it doesn't matter how sure the signals are.
        let is_closing = outcome.is_closed && !must_wait && !is_unread;
        let may_act = is_safe && !is_unread && !outcome.is_escalated && outcome.route.is_none();
        let mut asked: HashSet<&str> = open_case
            .into_iter()
            .flat_map(|case| case.asked.iter().map(String::as_str))
            .collect();
        outcome.actions.retain(|step| match step {
            FlowStep::AskJev(step) => may_ask && asked.insert(&step.signal),
            _ => true,
        });

        Some(Decision {
            level_score: level.min_score,
            mode: match (may_act || is_closing, is_automatic) {
                (true, _) => Mode::Automatic,
                (false, true) => Mode::Held,
                (false, false) => Mode::Review,
            },
            replaces_proposals: true,
            approved: None,
            actions: self.plan(&outcome, may_act, |step| {
                Some(!may_act && is_enforcement(step))
            }),
            is_unread,
            is_escalating: outcome.is_escalated,
            is_closing,
            route: outcome.route.filter(|_| !is_unread).map(str::to_owned),
        })
    }

    /// Decides for a case that closes at once because the list of open ones is full. What it
    /// can't do by itself is left out, since nobody will review it.
    fn decide_closing(
        &self,
        (level, steps): PlannedLevel<'_>,
        outside: &mut Outside<'_>,
    ) -> Decision {
        let outcome = run_steps(steps, self.values.clone(), outside);
        let is_unread = !outcome.unread.is_empty();
        let may_act =
            self.flow.can_act(level, self.signals, self.now) && !is_unread && !outcome.is_escalated;

        Decision {
            level_score: level.min_score,
            mode: if may_act { Mode::Automatic } else { Mode::Held },
            replaces_proposals: true,
            approved: None,
            actions: self.plan(&outcome, may_act, |step| {
                let is_question = matches!(step, FlowStep::AskJev(_));
                (!is_question && (may_act || !is_enforcement(step))).then_some(false)
            }),
            is_unread,
            is_escalating: false,
            is_closing: false,
            route: None,
        }
    }

    /// Plans actions. `is_proposed` says whether each waits for a moderator, or None to leave it
    /// out.
    fn plan(
        &self,
        outcome: &StepsOutcome<'_>,
        may_act: bool,
        is_proposed: impl Fn(&FlowStep) -> Option<bool>,
    ) -> Vec<PlannedAction> {
        let counting = ids(self.signals.iter().filter(|signal| signal.counts(self.now)));
        let justifying = ids(&self.flow.actionable(self.signals, self.now));
        let actions = outcome.actions.iter().enumerate();
        let planned = actions.filter_map(|(position, step)| {
            let is_justified = may_act && is_enforcement(step);
            Some(PlannedAction {
                step: (*step).clone(),
                position,
                is_proposed: is_proposed(step)?,
                signal_ids: if is_justified { &justifying } else { &counting }.clone(),
            })
        });

        planned.collect()
    }
}

/// Whether an action does something to the member or their messages.
fn is_enforcement(step: &FlowStep) -> bool {
    matches!(step, FlowStep::DeleteContent(_) | FlowStep::Infraction(_))
}

/// Plans what a flow does once a moderator gave their verdict on a case.
pub fn plan_verdict(
    flow: &Flow,
    steps: &[PlannedStep],
    score: i64,
    signals: &[WeightedSignal],
    now: i64,
    outside: &mut Outside<'_>,
) -> Vec<PlannedAction> {
    let latest = signals.iter().max_by_key(|signal| signal.observed_at(now));
    let mut values = latest.map(WeightedSignal::values).unwrap_or_default();
    values.extend(case_values(score, signals, false, now));
    let outcome = run_steps(steps, values, outside);
    let deciding = Deciding {
        flow,
        signals,
        now,
        values: Object::new(),
    };

    deciding.plan(&outcome, false, |step| {
        (!is_enforcement(step)).then_some(false)
    })
}

// The kinds of signal a server knows, and how each counts there.

/// A kind of signal with the server's own changes to it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownKind {
    pub kind: String,
    /// The only source that can send it.
    pub source: Source,
    /// The only app that can send it.
    pub app_id: Option<String>,
    pub label: String,
    pub subjects: &'static [SubjectKind],
    pub enabled: bool,
    pub weight: i64,
    pub min_confidence: f64,
    /// How long one counts, in milliseconds.
    #[serde(rename = "expiresAfterMs")]
    pub expires_after: i64,
}

impl KnownKind {
    /// What a signal of this kind adds to a score.
    pub fn weigh(&self, confidence: f64) -> i64 {
        if self.enabled && confidence >= self.min_confidence {
            self.weight
        } else {
            0
        }
    }
}

fn lifetime(duration: &str) -> Option<i64> {
    parse_duration(duration).map(|duration| duration as i64)
}

impl Detection {
    /// The custom signals that count, on or off. Those past the plan's limit are paused.
    fn custom_signals(&self, limits: &ServerLimits) -> impl Iterator<Item = &CustomSignal> {
        let limit = limits.get(Limit::CustomSignals) as usize;
        self.content_analysis.custom_signals.iter().take(limit)
    }

    /// The connected apps that count. Those past the plan's limit are paused.
    pub fn running_apps(&self, limits: &ServerLimits) -> impl Iterator<Item = &PluginApp> {
        let limit = limits.get(Limit::PluginApps) as usize;
        self.plugins.apps.iter().take(limit)
    }

    pub fn known_kind(&self, kind: &str, limits: &ServerLimits) -> Option<KnownKind> {
        // An app's kinds are set where the app is, and not with the others.
        for app in self.running_apps(limits) {
            if let Some(found) = app.kinds.iter().find(|found| found.kind == kind) {
                return Some(KnownKind {
                    kind: kind.to_owned(),
                    source: Source::Plugin,
                    app_id: Some(app.id.clone()),
                    label: found.label.clone(),
                    subjects: &[SubjectKind::Member],
                    enabled: true,
                    weight: found.weight,
                    min_confidence: found.min_confidence,
                    expires_after: lifetime(&found.expires_after).unwrap_or(14 * DAY),
                });
            }
        }

        let mut known = if kind.starts_with(CUSTOM_KIND_PREFIX) {
            let mut signals = self.custom_signals(limits);
            let signal = signals.find(|signal| custom_kind(&signal.id) == kind)?;
            KnownKind {
                kind: kind.to_owned(),
                source: Source::Content,
                app_id: None,
                label: signal.name.clone(),
                subjects: &[SubjectKind::Message, SubjectKind::Member],
                enabled: signal.enabled,
                weight: signal.weight,
                min_confidence: signal.min_confidence,
                expires_after: lifetime(&signal.expires_after).unwrap_or(DAY),
            }
        } else {
            let risk = RISK_KINDS.iter().map(|(_, kind)| kind);
            let mut kinds = CONTENT_KINDS.iter().chain(&REPORT_KINDS).chain(risk);
            let found = kinds.find(|found| found.kind == kind)?;

            KnownKind {
                kind: kind.to_owned(),
                source: found.source,
                app_id: None,
                label: found.label.to_owned(),
                subjects: found.subjects,
                enabled: self.is_on(found),
                weight: found.weight,
                min_confidence: 0.0,
                expires_after: found.expires_after,
            }
        };

        if let Some(settings) = self.signals.get(kind) {
            known.enabled = settings.enabled;
            known.weight = settings.weight.unwrap_or(known.weight);
            known.min_confidence = settings.min_confidence.unwrap_or(known.min_confidence);
            let changed = settings.expires_after.as_deref().and_then(lifetime);
            known.expires_after = changed.unwrap_or(known.expires_after);
        }

        Some(known)
    }

    /// Whether the switch is on that one of Repaint's own kinds has in the settings.
    fn is_on(&self, kind: &SignalKind) -> bool {
        if let Some(check) = RiskCheck::from_kind(kind.kind) {
            return self.risk_analysis.is_on(check);
        }

        if kind.kind == FILTER_BYPASS.kind {
            self.content_analysis.filter_bypass.enabled
        } else if [IMAGE_BACKUP.kind, IMAGE_UNCHECKED.kind].contains(&kind.kind) {
            self.content_analysis.image_backup
        } else if kind.kind == MESSAGE_REPORT.kind {
            self.report_signals
        } else {
            true
        }
    }
}

/// An action's settings, as they're stored.
pub fn action_params(step: &FlowStep) -> Value {
    let mut params = json!(step);
    if let Some(params) = params.as_object_mut() {
        params.remove("type");
    }
    params
}
