//! What happens to a server's cases, all in one transaction: signals join them, flows decide on
//! them, and everything goes into their history.

use std::collections::{BTreeMap, HashMap, HashSet};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, OptionalExtension, PgExpressionMethods,
    QueryDsl, QueryResult, QueryableByName, SelectableHelper,
    dsl::{count_star, sql},
    pg::Pg,
    sql_query,
    sql_types::{Array, Bool, Integer, Nullable, Text, Timestamptz},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::{Timestamp, ToSpan};
use repaint_config::{
    detection::{
        self as rules, Closing, ContentAnalysis, Decision, Evaluation, Flow, Input, MODERATOR_FLAG,
        OpenCase, PlannedAction, Queue, SignalContext, Source, Subject, SubjectKind,
        WeightedSignal, action_params, evaluate, plan_verdict, sort_arrivals,
    },
    expressions::Outside,
    json_number,
    tiers::Limit,
};
use repaint_database::{
    CountedTable, next_id, next_ids,
    tables::{
        DetectionActionStatus, DetectionActionType, DetectionActorType, DetectionCaseEventType,
        DetectionCaseStatus, DetectionCloseReason, DetectionGapReason, DetectionSubjectType,
        SignalSource, UsageKind, detection_action, detection_case, detection_case_event,
        detection_case_signal, detection_gap, detection_signal, plugin_app_state,
    },
};
use serde_json::{Value, json};

use super::{
    Context, skips,
    store::{HeardChange, ReportedGap, write_notices},
};
use crate::lib::{
    custom_commands::random,
    media::queries::{add_usage, usage},
    utils::GuildId,
    variables::iso,
};

/// The most unused signals one evaluation reads, newest first.
pub const MAX_CANDIDATES: i64 = 200;

/// The most earlier gaps that a new case notes.
const MAX_OPENING_GAPS: i64 = 50;

/// The most cases that expire at once because of their age.
const MAX_OVERDUE: i64 = 500;

// What rows count as in a server's storage, besides their own details.
const CASE_BYTES: i32 = 512;
pub const EVENT_BYTES: i32 = 256;
const ACTION_BYTES: i32 = 384;
const FLOW_DAY_BYTES: i32 = 192;
const KIND_DAY_BYTES: i32 = 128;

/// How many bytes something takes as JSON.
pub fn json_bytes(value: &impl serde::Serialize) -> i32 {
    serde_json::to_vec(value).map_or(0, |json| json.len() as i32)
}

pub fn millisecond(time: i64) -> Timestamp {
    Timestamp::from_millisecond(time).unwrap_or(Timestamp::MAX)
}

pub fn subject_type(kind: SubjectKind) -> DetectionSubjectType {
    match kind {
        SubjectKind::Member => DetectionSubjectType::Member,
        SubjectKind::Message => DetectionSubjectType::Message,
        SubjectKind::Channel => DetectionSubjectType::Channel,
        SubjectKind::Server => DetectionSubjectType::Server,
    }
}

fn subject_kind(kind: DetectionSubjectType) -> SubjectKind {
    match kind {
        DetectionSubjectType::Member => SubjectKind::Member,
        DetectionSubjectType::Message => SubjectKind::Message,
        DetectionSubjectType::Channel => SubjectKind::Channel,
        DetectionSubjectType::Server => SubjectKind::Server,
    }
}

pub fn signal_source(source: Source) -> SignalSource {
    match source {
        Source::Content => SignalSource::Content,
        Source::Risk => SignalSource::Risk,
        Source::Report => SignalSource::Report,
        Source::Plugin => SignalSource::Plugin,
    }
}

fn source(source: SignalSource) -> Source {
    match source {
        SignalSource::Content => Source::Content,
        SignalSource::Risk => Source::Risk,
        SignalSource::Report => Source::Report,
        SignalSource::Plugin => Source::Plugin,
    }
}

/// Runs something that may use the time or chance, as expressions can.
pub fn with_outside<T>(now: Timestamp, run: impl FnOnce(&mut Outside<'_>) -> T) -> T {
    run(&mut Outside {
        now: now.as_second(),
        random: &mut random,
    })
}

#[derive(Clone, Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_case)]
pub struct Case {
    pub id: i32,
    pub flow_id: String,
    pub flow_name: String,
    pub subject_type: DetectionSubjectType,
    pub subject_id: String,
    pub member_id: Option<String>,
    pub status: DetectionCaseStatus,
    pub score: i32,
    pub peak_score: i32,
    pub band: i32,
    pub alerted_band: i32,
    pub level_score: i32,
    pub held_level: Option<i32>,
    pub waits_for_review: bool,
    pub escalated_at: Option<Timestamp>,
    pub opened_at: Timestamp,
    pub updated_at: Timestamp,
    pub next_expiry_at: Option<Timestamp>,
    pub closed_at: Option<Timestamp>,
    pub closed_by_type: Option<DetectionActorType>,
    pub closed_by_id: Option<String>,
    pub close_reason: Option<DetectionCloseReason>,
}

impl Case {
    pub fn is_open(&self) -> bool {
        self.status == DetectionCaseStatus::Open
    }

    fn subject(&self) -> Subject {
        Subject {
            kind: subject_kind(self.subject_type),
            id: self.subject_id.clone(),
            member_id: self.member_id.clone(),
        }
    }

    /// Whether it's about the same thing as something else.
    pub fn is_about(&self, subject: &Subject) -> bool {
        self.subject_type == subject_type(subject.kind) && self.subject_id == subject.id
    }
}

/// Who did something to a case.
#[derive(Clone, Debug)]
pub struct Actor {
    pub kind: DetectionActorType,
    pub id: Option<String>,
}

impl Actor {
    pub const SYSTEM: Self = Self {
        kind: DetectionActorType::System,
        id: None,
    };

    pub fn flow(id: &str) -> Self {
        Self {
            kind: DetectionActorType::Flow,
            id: Some(id.to_owned()),
        }
    }

    pub fn moderator(id: impl ToString) -> Self {
        Self {
            kind: DetectionActorType::Moderator,
            id: Some(id.to_string()),
        }
    }
}

/// What happened to a case.
#[derive(Clone, Debug)]
pub struct CaseResult {
    pub case_id: i32,
    pub is_new: bool,
    pub status: DetectionCaseStatus,
    /// A band that wasn't alerted before.
    pub alerts_band: Option<i32>,
    /// The flow's oldest case, if it expired to make room.
    pub expired_case_id: Option<i32>,
    /// Whether a step escalated it just now.
    pub escalates: bool,
}

/// What one flow made of a subject's signals.
#[derive(Debug, Default)]
pub struct Pass<'c> {
    /// Whether the list of open cases was too full for a new one.
    pub is_refused: bool,
    /// A case that moved comes before the one it became.
    pub cases: Vec<CaseResult>,
    /// Flows that were passed signals, to be evaluated next.
    pub follow_ups: Vec<(&'c Flow, Subject)>,
    /// Flows with a route to a flow that isn't running.
    pub unrouted: Vec<&'c Flow>,
    pub full: Vec<&'c Flow>,
}

/// Why a case can't move to a flow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveRefusal {
    Off,
    Differs,
    AlreadyUsed,
    NotTaken,
    QueueFull,
}

impl MoveRefusal {
    /// What it's saved as.
    pub fn key(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Differs => "differs",
            Self::AlreadyUsed => "already_used",
            Self::NotTaken => "not_taken",
            Self::QueueFull => "queue_full",
        }
    }
}

/// Signals that come to a flow with a case or a moderator's flag.
#[derive(Default)]
pub struct Arriving {
    pub signal_ids: Vec<i32>,
    /// Whether the case is a person's to close.
    pub must_wait: bool,
    /// Whether a case they came from gives up its place in the list of open ones.
    pub frees_place: bool,
    /// Whether they open a case however low the score is.
    pub must_open: bool,
}

/// A signal that a flow hasn't used yet.
#[derive(Clone, Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_signal)]
struct Candidate {
    id: i32,
    kind: String,
    source: SignalSource,
    producer: String,
    confidence: f64,
    fallback: bool,
    expires_at: Timestamp,
    member_id: Option<String>,
    channel_id: Option<String>,
    observed_at: Timestamp,
    facts: Option<Value>,
    evidence: Value,
    subject_type: DetectionSubjectType,
    subject_id: String,
    used_by_flows: Option<Vec<String>>,
}

impl Candidate {
    fn weighted(&self, weight: i64) -> WeightedSignal {
        let facts = self.facts.clone();
        WeightedSignal {
            id: self.id,
            kind: self.kind.clone(),
            source: source(self.source),
            confidence: self.confidence,
            fallback: self.fallback,
            expires_at: self.expires_at.as_millisecond(),
            is_answer: self.evidence["asked"] == true,
            weight,
            context: Some(SignalContext {
                member_id: self.member_id.clone(),
                channel_id: self.channel_id.clone(),
                observed_at: self.observed_at.as_millisecond(),
                facts: facts.and_then(|facts| serde_json::from_value(facts).ok()),
            }),
        }
    }

    fn subject(&self) -> Subject {
        Subject {
            kind: subject_kind(self.subject_type),
            id: self.subject_id.clone(),
            member_id: self.member_id.clone(),
        }
    }

    fn was_used_by(&self, flow: &Flow) -> bool {
        let used = self.used_by_flows.as_ref();
        used.is_some_and(|flows| flows.contains(&flow.id))
    }
}

/// Gets a server's newest signals, without weights, and what each is about.
pub async fn newest_signals(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    since: Timestamp,
    limit: i64,
) -> QueryResult<Vec<(WeightedSignal, Subject)>> {
    let found: Vec<Candidate> = detection_signal::table
        .filter(detection_signal::guild_id.eq(guild_id.to_string()))
        .filter(detection_signal::observed_at.ge(since))
        .order((
            detection_signal::observed_at.desc(),
            detection_signal::id.desc(),
        ))
        .limit(limit)
        .select(Candidate::as_select())
        .load(connection)
        .await?;

    let found = found.iter();
    Ok(found
        .map(|signal| (signal.weighted(0), signal.subject()))
        .collect())
}

/// What a flow would do with the signals about something.
struct Plan<'c> {
    flow: &'c Flow,
    subject: Subject,
    open_case: Option<Case>,
    counted: Vec<Candidate>,
    weighted: Vec<WeightedSignal>,
    ignored: Vec<i32>,
    /// The signals to pass on, and where.
    routed: Vec<(Candidate, &'c Flow)>,
    is_target_missing: bool,
    is_unread: bool,
    evaluation: Evaluation,
}

/// Something a case should say wasn't checked.
type Note = (String, DetectionGapReason);

/// Changes to one server's cases. Other servers don't wait for them.
pub struct Work<'w> {
    pub connection: &'w mut AsyncPgConnection,
    pub context: &'w Context,
    /// How much the server stores for detection, with the changes so far.
    pub used_bytes: i64,
    started_with: i64,
    totals: Totals,
    /// What plugin apps may hear about.
    changes: Vec<HeardChange>,
}

impl<'w> Work<'w> {
    /// Starts changes inside a transaction that holds the server's lock.
    pub async fn begin(
        connection: &'w mut AsyncPgConnection,
        context: &'w Context,
    ) -> QueryResult<Self> {
        let used_bytes = usage(connection, context.guild, UsageKind::Detection).await?;
        Ok(Self {
            connection,
            context,
            used_bytes,
            started_with: used_bytes,
            totals: Totals::default(),
            changes: Vec::new(),
        })
    }

    /// Writes what's only known at the end, and returns how many notices for plugin apps had to be
    /// dropped.
    pub async fn finish(mut self) -> QueryResult<usize> {
        // Totals are small, so they're kept even when the storage is full.
        if self.context.detection().statistics_days > 0 {
            self.write_totals().await?;
        }

        // Every case has the signals now that it's going to have.
        let changes = std::mem::take(&mut self.changes);
        let dropped = write_notices(self.connection, self.context, &changes).await?;
        let change = self.used_bytes - self.started_with;
        let guild_id = &self.context.guild_id;
        add_usage(self.connection, guild_id, UsageKind::Detection, change).await?;

        Ok(dropped)
    }

    pub async fn case(&mut self, id: i32) -> QueryResult<Option<Case>> {
        detection_case::table
            .find((&self.context.guild_id, id))
            .select(Case::as_select())
            .first(self.connection)
            .await
            .optional()
    }

    /// Adds to a case's history. `data` never holds anything a member wrote.
    pub async fn write_event(
        &mut self,
        case: &Case,
        kind: DetectionCaseEventType,
        actor: &Actor,
        data: Value,
    ) -> QueryResult<()> {
        use detection_case_event as event;

        let guild_id = &self.context.guild_id;
        let size = EVENT_BYTES + json_bytes(&data);
        let id = next_id(self.connection, guild_id, CountedTable::DetectionCaseEvent).await?;
        if let Some(change) = HeardChange::of(case.id, id, kind, &data) {
            self.changes.push(change);
        }

        diesel::insert_into(event::table)
            .values((
                event::guild_id.eq(guild_id),
                event::id.eq(id),
                event::case_id.eq(case.id),
                event::type_.eq(kind),
                event::actor_type.eq(actor.kind),
                event::actor_id.eq(&actor.id),
                event::status.eq(case.status),
                event::score.eq(case.score),
                event::band.eq(case.band),
                event::data.eq(data),
                event::created_at.eq(self.context.now),
                event::size.eq(size),
            ))
            .execute(self.connection)
            .await?;
        self.used_bytes += i64::from(size);

        Ok(())
    }

    /// Notes in a case's history that something wasn't checked.
    async fn write_gap(
        &mut self,
        case: &Case,
        (input, reason): (&str, DetectionGapReason),
        producer: &str,
        observed_at: Timestamp,
    ) -> QueryResult<()> {
        let data = json!({
            "input": input,
            "reason": reason.name(),
            "producer": producer,
            "observed_at": iso(observed_at),
        });

        self.write_event(
            case,
            DetectionCaseEventType::CoverageGap,
            &Actor::SYSTEM,
            data,
        )
        .await
    }

    // Closing cases, and what expires.

    /// Gets a case's signals, with the weights they joined with.
    pub async fn attached(&mut self, case_id: i32) -> QueryResult<Vec<WeightedSignal>> {
        use detection_case_signal as link;

        let rows: Vec<(Candidate, i32)> = link::table
            .inner_join(
                detection_signal::table.on(detection_signal::guild_id
                    .eq(link::guild_id)
                    .and(detection_signal::id.eq(link::signal_id))),
            )
            .filter(link::guild_id.eq(&self.context.guild_id))
            .filter(link::case_id.eq(case_id))
            .select((Candidate::as_select(), link::weight))
            .load(self.connection)
            .await?;

        let signals = rows.iter().map(|(signal, weight)| WeightedSignal {
            // Only a signal that just arrived can ask for an answer.
            is_answer: false,
            ..signal.weighted((*weight).into())
        });

        Ok(signals.collect())
    }

    /// Works out a case's score again once signals in it expired. It stays open, and nothing acts
    /// on it: only new signals do that.
    pub async fn refresh(&mut self, case: &Case) -> QueryResult<Case> {
        let signals = self.attached(case.id).await?;
        let now = self.context.now.as_millisecond();
        let counting = || {
            let live = signals.iter().filter(|signal| signal.expires_at > now);
            live.filter(|signal| signal.weight > 0)
        };
        let score: i64 = counting().map(|signal| signal.weight).sum();
        let next = counting().map(|signal| signal.expires_at).min();
        let since = case
            .next_expiry_at
            .unwrap_or(case.updated_at)
            .as_millisecond();
        let expired: Vec<_> = signals
            .iter()
            .filter(|signal| signal.weight > 0 && (since..=now).contains(&signal.expires_at))
            .map(|signal| signal.id)
            .collect();

        // One whose flow is gone has no bands to measure with, so it keeps its own.
        let flow = self.context.flow(&case.flow_id);
        let band = flow.map_or(case.band, |flow| flow.band(score) as i32);
        let updated: Case = diesel::update(detection_case::table)
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::id.eq(case.id))
            .set((
                detection_case::score.eq(score as i32),
                detection_case::band.eq(band),
                detection_case::next_expiry_at.eq(next.map(millisecond)),
                detection_case::updated_at.eq(self.context.now),
            ))
            .returning(Case::as_returning())
            .get_result(self.connection)
            .await?;

        if !expired.is_empty() {
            let data = json!({ "signal_ids": expired, "previous_score": case.score });
            let kind = DetectionCaseEventType::SignalsExpired;
            self.write_event(&updated, kind, &Actor::SYSTEM, data)
                .await?;
        }

        Ok(updated)
    }

    /// Drops a case's actions that haven't started, and returns which.
    pub async fn cancel(
        &mut self,
        case_id: i32,
        statuses: &[DetectionActionStatus],
    ) -> QueryResult<Vec<i32>> {
        diesel::update(detection_action::table)
            .filter(detection_action::guild_id.eq(&self.context.guild_id))
            .filter(detection_action::case_id.eq(case_id))
            .filter(detection_action::status.eq_any(statuses))
            .set(detection_action::status.eq(DetectionActionStatus::Cancelled))
            .returning(detection_action::id)
            .get_results(self.connection)
            .await
    }

    /// Closes a case, or changes how a closed one ended.
    pub async fn close(
        &mut self,
        case: &Case,
        status: DetectionCaseStatus,
        reason: DetectionCloseReason,
        actor: &Actor,
        mut data: Value,
    ) -> QueryResult<Case> {
        let now = self.context.now;
        let closed: Case = diesel::update(detection_case::table)
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::id.eq(case.id))
            .set((
                detection_case::status.eq(status),
                detection_case::close_reason.eq(reason),
                detection_case::closed_at.eq(now),
                detection_case::closed_by_type.eq(actor.kind),
                detection_case::closed_by_id.eq(&actor.id),
                detection_case::next_expiry_at.eq(None::<Timestamp>),
                detection_case::updated_at.eq(now),
            ))
            .returning(Case::as_returning())
            .get_result(self.connection)
            .await?;

        data["from"] = case.status.name().into();
        data["reason"] = reason.name().into();
        self.write_event(&closed, DetectionCaseEventType::StatusChanged, actor, data)
            .await?;

        let kinds = if outcome(&closed).is_verdict() {
            self.kinds_in(case.id).await?
        } else {
            Vec::new()
        };
        self.totals.closed(case, &closed, kinds);

        Ok(closed)
    }

    async fn kinds_in(&mut self, case_id: i32) -> QueryResult<Vec<String>> {
        use detection_case_signal as link;

        let guild_id = &self.context.guild_id;
        let attached = link::table
            .filter(link::guild_id.eq(guild_id))
            .filter(link::case_id.eq(case_id))
            .select(link::signal_id);

        detection_signal::table
            .filter(detection_signal::guild_id.eq(guild_id))
            .filter(detection_signal::id.eq_any(attached))
            .select(detection_signal::kind)
            .distinct()
            .load(self.connection)
            .await
    }

    /// Expires a case that nobody reviewed, with what it proposed.
    pub async fn expire(
        &mut self,
        case: &Case,
        reason: DetectionCloseReason,
        actor: &Actor,
    ) -> QueryResult<Case> {
        let cancelled = self
            .cancel(case.id, &[DetectionActionStatus::Proposed])
            .await?;
        let data = json!({ "cancelled": cancelled });
        self.close(case, DetectionCaseStatus::Expired, reason, actor, data)
            .await
    }

    /// Expires the open cases that are older than the plan allows, and returns how many.
    pub async fn expire_overdue(&mut self) -> QueryResult<usize> {
        let age = self.context.limit(Limit::CaseAgeDays) * 24;
        let cutoff = self.context.now - age.hours();
        let overdue: Vec<Case> = detection_case::table
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::status.eq(DetectionCaseStatus::Open))
            .filter(detection_case::opened_at.le(cutoff))
            .order(detection_case::opened_at)
            .limit(MAX_OVERDUE)
            .select(Case::as_select())
            .load(self.connection)
            .await?;

        for case in &overdue {
            self.expire(case, DetectionCloseReason::AgeLimit, &Actor::SYSTEM)
                .await?;
        }

        Ok(overdue.len())
    }

    // What flows make of signals.

    /// Runs a flow over the unused signals about something.
    pub async fn evaluate(
        &mut self,
        flow: &'w Flow,
        subject: Subject,
        arriving: Arriving,
    ) -> QueryResult<Pass<'w>> {
        let plan = self.plan(flow, subject, arriving).await?;
        self.commit(plan).await
    }

    /// Works out what a flow would do. This changes nothing, except that a case whose signals
    /// already expired is brought up to date.
    async fn plan(
        &mut self,
        flow: &'w Flow,
        subject: Subject,
        arriving: Arriving,
    ) -> QueryResult<Plan<'w>> {
        let now = self.context.now;
        let mut open_case: Option<Case> = detection_case::table
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::flow_id.eq(&flow.id))
            .filter(detection_case::subject_type.eq(subject_type(subject.kind)))
            .filter(detection_case::subject_id.eq(&subject.id))
            .filter(detection_case::status.eq(DetectionCaseStatus::Open))
            .select(Case::as_select())
            .first(self.connection)
            .await
            .optional()?;

        if let Some(case) = &open_case
            && case.next_expiry_at.is_some_and(|expiry| expiry <= now)
        {
            open_case = Some(self.refresh(case).await?);
        }

        let known = match &open_case {
            None => None,
            Some(case) => Some(OpenCase {
                peak_score: case.peak_score.into(),
                alerted_band: case.alerted_band.into(),
                level_score: case.level_score.into(),
                held_level: case.held_level.map(Into::into),
                waits_for_review: case.waits_for_review,
                is_escalated: case.escalated_at.is_some(),
                asked: self.asked(case.id).await?,
                signals: self.attached(case.id).await?,
            }),
        };

        let arrived = self.unused(flow, &subject, &arriving.signal_ids).await?;

        // A moderator's flag skips the steps for arriving signals, so none can drop it.
        let (flags, arrived): (Vec<_>, Vec<_>) = arrived
            .into_iter()
            .partition(|(signal, _)| signal.kind == MODERATOR_FLAG.kind);
        let weighted: Vec<_> = arrived.iter().map(|(_, signal)| signal.clone()).collect();
        let analysis = flow.analyze();
        let sorted = with_outside(now, |outside| {
            sort_arrivals(&analysis.arrival, &weighted, outside)
        });
        let mut counted: Vec<_> = sorted
            .counted
            .iter()
            .map(|index| arrived[*index].clone())
            .collect();
        counted.extend(flags);

        let mut routed = Vec::new();
        let mut is_target_missing = false;
        for (index, flow_id) in &sorted.routed {
            let signal = &arrived[*index];
            let target = self.context.running_flow(flow_id);
            is_target_missing |= target.is_none();
            // One that can't be passed on counts here, so it's never lost.
            match target.filter(|target| !signal.0.was_used_by(target)) {
                Some(target) => routed.push((signal.0.clone(), target)),
                None => counted.push(signal.clone()),
            }
        }

        let (counted, weighted): (Vec<_>, Vec<_>) = counted.into_iter().unzip();

        let mut queue = self.queue(&flow.id).await?;
        queue.open_count -= i64::from(arriving.frees_place);
        let input = Input {
            flow,
            analysis: &analysis,
            open_case: known.as_ref(),
            arrived: &weighted,
            queue,
            now: now.as_millisecond(),
            must_wait: arriving.must_wait,
            must_open: arriving.must_open,
        };

        Ok(Plan {
            evaluation: with_outside(now, |outside| evaluate(&input, outside)),
            flow,
            subject,
            open_case,
            counted,
            weighted,
            ignored: sorted
                .ignored
                .iter()
                .map(|index| arrived[*index].0.id)
                .collect(),
            routed,
            is_target_missing,
            is_unread: sorted.is_unread,
        })
    }

    /// Gets the custom signals that a case asked Jev about.
    async fn asked(&mut self, case_id: i32) -> QueryResult<Vec<String>> {
        let asked: Vec<Value> = detection_action::table
            .filter(detection_action::guild_id.eq(&self.context.guild_id))
            .filter(detection_action::case_id.eq(case_id))
            .filter(detection_action::type_.eq(DetectionActionType::AskJev))
            .select(detection_action::params)
            .load(self.connection)
            .await?;

        let asked = asked.iter().filter_map(|params| params["signal"].as_str());
        Ok(asked.map(str::to_owned).collect())
    }

    async fn queue(&mut self, flow_id: &str) -> QueryResult<Queue> {
        let open: Vec<(String, i64)> = detection_case::table
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::status.eq(DetectionCaseStatus::Open))
            .group_by(detection_case::flow_id)
            .select((detection_case::flow_id, count_star()))
            .load(self.connection)
            .await?;

        Ok(Queue {
            open_count: open.iter().map(|(_, count)| count).sum(),
            limit: self.context.limit(Limit::OpenCases),
            has_open_case_of_flow: open.iter().any(|(id, _)| id == flow_id),
        })
    }

    /// Gets the signals about something that a flow receives and hasn't used, newest first.
    async fn unused(
        &mut self,
        flow: &Flow,
        subject: &Subject,
        arriving: &[i32],
    ) -> QueryResult<Vec<(Candidate, WeightedSignal)>> {
        use detection_signal as signal;

        let is_routed = || {
            sql::<Bool>("")
                .bind::<Text, _>(flow.id.clone())
                .sql(r#" = ANY("routed_to")"#)
        };
        let is_unused = sql::<Bool>("NOT (")
            .bind::<Text, _>(flow.id.clone())
            .sql(r#" = ANY("used_by_flows"))"#);
        let sources: Vec<_> = flow
            .listens
            .sources
            .iter()
            .copied()
            .map(signal_source)
            .collect();

        let mut found = signal::table
            .filter(signal::guild_id.eq(&self.context.guild_id))
            .filter(signal::expires_at.gt(self.context.now))
            .filter(is_unused)
            // Only the flow a moderator chose gets their flag, whatever else flows listen to.
            .filter(
                signal::kind
                    .ne(MODERATOR_FLAG.kind)
                    .or(is_routed())
                    .or(signal::id.eq_any(arriving)),
            )
            .filter(
                signal::source
                    .eq_any(sources)
                    .or(signal::kind.eq_any(&flow.listens.kinds))
                    .or(is_routed())
                    .or(signal::id.eq_any(arriving)),
            )
            .order((signal::observed_at.desc(), signal::id.desc()))
            .limit(MAX_CANDIDATES)
            .select(Candidate::as_select())
            .into_boxed();

        let gathers_messages =
            subject.kind == SubjectKind::Member && flow.case_subject == rules::CaseSubject::Member;
        found = if gathers_messages {
            let about = [DetectionSubjectType::Member, DetectionSubjectType::Message];
            found
                .filter(signal::member_id.eq(&subject.id))
                .filter(signal::subject_type.eq_any(about))
        } else {
            found
                .filter(signal::subject_type.eq(subject_type(subject.kind)))
                .filter(signal::subject_id.eq(&subject.id))
        };

        let context = self.context;
        let rows = found.load(self.connection).await?;
        let counted = rows.into_iter().filter_map(|signal: Candidate| {
            let kind = context.known_kind(&signal.kind)?;
            let weighted = signal.weighted(kind.weigh(signal.confidence));
            kind.enabled.then_some((signal, weighted))
        });

        Ok(counted.collect())
    }

    /// Saves what a flow decided. A level that moves the case to another flow does so here.
    async fn commit(&mut self, plan: Plan<'w>) -> QueryResult<Pass<'w>> {
        let flow = plan.flow;
        let mut pass = Pass::default();
        if plan.is_target_missing {
            pass.unrouted.push(flow);
        }

        // Signals that were ignored or passed on are used up here, so they aren't read again.
        let mut used = plan.ignored.clone();
        used.extend(plan.routed.iter().map(|(signal, _)| signal.id));
        self.mark_used(flow, &used).await?;

        for (signal, target) in &plan.routed {
            self.mark_routed(&target.id, &[signal.id]).await?;
            let subject = target.case_subject.of(&signal.subject());
            pass.follow_ups.push((target, subject));
        }

        let change = match &plan.evaluation {
            Evaluation::Change(change) => change,
            Evaluation::None { .. } => return Ok(pass),
            Evaluation::Refused { .. } => {
                pass.is_refused = true;
                return Ok(pass);
            }
        };

        let notes = self.notes(&plan, change).await?;
        let (case, result) = self.apply(&plan, change, notes).await?;

        if change.is_queue_full {
            pass.full.push(flow);
        }

        let is_open = result.status == DetectionCaseStatus::Open;
        pass.cases.push(result);

        match &change.route {
            Some(target) if is_open => self.route(pass, flow, case, target).await,
            _ => Ok(pass),
        }
    }

    /// What a case should say wasn't checked.
    async fn notes(
        &mut self,
        plan: &Plan<'_>,
        change: &rules::CaseChange,
    ) -> QueryResult<Vec<Note>> {
        let detection = self.context.detection();
        let mut notes = self.quiet_apps(plan.flow).await?;
        let decision = change.decision.as_ref();
        if plan.is_unread || decision.is_some_and(|decision| decision.is_unread) {
            let note = ("flow_conditions", DetectionGapReason::Unavailable);
            notes.push((note.0.to_owned(), note.1));
        }

        let is_scanned = |signal: &Candidate| signal.source == SignalSource::Content;
        if plan.counted.iter().any(is_scanned) {
            let scanning = &detection.content_analysis;
            if has_conditions(scanning) {
                notes.push((
                    "scan_conditions".to_owned(),
                    DetectionGapReason::Conditional,
                ));
            }

            // Media is only read while there's a channel to see it in.
            if scanning.enabled && detection.alerts.webhook.is_none() {
                notes.push(("server_media".to_owned(), DetectionGapReason::Unsupported));
            }
        }

        Ok(notes)
    }

    /// Notes each app the flow listens to that hasn't been heard from lately.
    async fn quiet_apps(&mut self, flow: &Flow) -> QueryResult<Vec<Note>> {
        let context = self.context;
        let plugins = &context.detection().plugins;
        let apps = context.detection().running_apps(context.limits());
        let listens = &flow.listens;
        let apps: Vec<_> = apps
            .filter(|app| {
                let mut kinds = app.kinds.iter();
                !app.kinds.is_empty()
                    && (listens.sources.contains(&Source::Plugin)
                        || kinds.any(|kind| listens.kinds.contains(&kind.kind)))
            })
            .map(|app| &app.id)
            .collect();
        if apps.is_empty() {
            return Ok(Vec::new());
        }

        let since = context.now - plugins.quiet_after_minutes.minutes();
        let heard: Vec<String> = plugin_app_state::table
            .filter(plugin_app_state::guild_id.eq(&context.guild_id))
            .filter(plugin_app_state::app_id.eq_any(&apps))
            .filter(plugin_app_state::heard_at.gt(since))
            .select(plugin_app_state::app_id)
            .load(self.connection)
            .await?;

        let quiet = apps.into_iter().filter(|app| !heard.contains(app));
        let notes = quiet.map(|app| (format!("plugin.{app}"), DetectionGapReason::Unavailable));

        Ok(notes.collect())
    }

    async fn apply(
        &mut self,
        plan: &Plan<'_>,
        change: &rules::CaseChange,
        notes: Vec<Note>,
    ) -> QueryResult<(Case, CaseResult)> {
        let flow = plan.flow;
        let actor = Actor::flow(&flow.id);
        let expired_case_id = if change.expires_oldest {
            Some(self.expire_oldest(flow).await?)
        } else {
            None
        };
        let mut case = match &plan.open_case {
            Some(case) => self.update(case.id, change).await?,
            None => self.open(plan, change).await?,
        };
        self.attach(&case, plan).await?;
        self.note_once(&case, flow, notes).await?;

        if let Some(band) = change.alerts_band {
            let kind = DetectionCaseEventType::BandRaised;
            self.write_event(&case, kind, &actor, json!({ "band": band }))
                .await?;
        }

        if change.escalates {
            let kind = DetectionCaseEventType::Escalated;
            self.write_event(&case, kind, &actor, json!({})).await?;
        }

        if let Some(decision) = &change.decision {
            self.decide(&case, decision).await?;
        }

        if let Some(closing) = change.closes {
            let reason = match closing {
                Closing::FlowPolicy => DetectionCloseReason::FlowPolicy,
                Closing::OverflowClosed => DetectionCloseReason::OverflowClosed,
                Closing::ClosedByStep => DetectionCloseReason::ClosedByStep,
            };
            let status = DetectionCaseStatus::AutoResolved;
            case = self.close(&case, status, reason, &actor, json!({})).await?;
        }

        let result = CaseResult {
            case_id: case.id,
            is_new: change.opens,
            status: case.status,
            alerts_band: change.alerts_band.map(|band| band as i32),
            expired_case_id,
            escalates: change.escalates,
        };

        Ok((case, result))
    }

    async fn update(&mut self, id: i32, change: &rules::CaseChange) -> QueryResult<Case> {
        let now = self.context.now;
        diesel::update(detection_case::table)
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::id.eq(id))
            .set((
                detection_case::score.eq(change.score as i32),
                detection_case::peak_score.eq(change.peak_score as i32),
                detection_case::band.eq(change.band as i32),
                detection_case::alerted_band.eq(change.alerted_band as i32),
                detection_case::level_score.eq(change.level_score as i32),
                detection_case::held_level.eq(change.held_level.map(|level| level as i32)),
                detection_case::waits_for_review.eq(change.waits_for_review),
                // None leaves it as it is.
                change
                    .escalates
                    .then(|| detection_case::escalated_at.eq(now)),
                detection_case::next_expiry_at.eq(change.next_expiry.map(millisecond)),
                detection_case::updated_at.eq(now),
            ))
            .returning(Case::as_returning())
            .get_result(self.connection)
            .await
    }

    async fn expire_oldest(&mut self, flow: &Flow) -> QueryResult<i32> {
        let oldest: Case = detection_case::table
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::flow_id.eq(&flow.id))
            .filter(detection_case::status.eq(DetectionCaseStatus::Open))
            .order((detection_case::opened_at, detection_case::id))
            .select(Case::as_select())
            .first(self.connection)
            .await?;

        let reason = DetectionCloseReason::OverflowExpired;
        self.expire(&oldest, reason, &Actor::flow(&flow.id)).await?;

        Ok(oldest.id)
    }

    /// Opens a case, with what's already known not to have been checked about its subject.
    async fn open(&mut self, plan: &Plan<'_>, change: &rules::CaseChange) -> QueryResult<Case> {
        let flow = plan.flow;
        let subject = &plan.subject;
        let guild_id = &self.context.guild_id;
        let now = self.context.now;
        let id = next_id(self.connection, guild_id, CountedTable::DetectionCase).await?;
        diesel::insert_into(detection_case::table)
            .values((
                detection_case::guild_id.eq(guild_id),
                detection_case::id.eq(id),
                detection_case::flow_id.eq(&flow.id),
                detection_case::flow_name.eq(&flow.name),
                detection_case::subject_type.eq(subject_type(subject.kind)),
                detection_case::subject_id.eq(&subject.id),
                detection_case::member_id.eq(&subject.member_id),
                detection_case::status.eq(DetectionCaseStatus::Open),
                detection_case::score.eq(0),
                detection_case::peak_score.eq(0),
                detection_case::band.eq(0),
                detection_case::alerted_band.eq(0),
                detection_case::opened_at.eq(now),
                detection_case::updated_at.eq(now),
                detection_case::size.eq(CASE_BYTES),
            ))
            .execute(self.connection)
            .await?;

        let case = self.update(id, change).await?;
        self.used_bytes += i64::from(CASE_BYTES);
        self.totals.opened(&case);
        let data = json!({
            "flow_name": flow.name,
            "subject_type": case.subject_type.name(),
            "subject_id": subject.id,
        });
        let actor = Actor::flow(&flow.id);
        self.write_event(&case, DetectionCaseEventType::Opened, &actor, data)
            .await?;

        let member = (subject.kind == SubjectKind::Member).then_some(&subject.id);
        let gaps = self.gaps_about(subject, member).await?;
        for gap in gaps.iter().rev() {
            if flow.case_subject.of(&gap.subject()).is_same(subject) {
                let about = (gap.input.as_str(), gap.reason);
                self.write_gap(&case, about, &gap.producer, gap.observed_at)
                    .await?;
            }
        }

        let arrived: Vec<_> = plan.counted.iter().map(|signal| signal.id).collect();
        let is_member_flow = flow.case_subject == rules::CaseSubject::Member;
        skips::note_on_new_case(self, &case, &arrived, is_member_flow).await?;

        Ok(case)
    }

    async fn gaps_about(
        &mut self,
        subject: &Subject,
        member: Option<&String>,
    ) -> QueryResult<Vec<Gap>> {
        let is_about = detection_gap::subject_type
            .eq(subject_type(subject.kind))
            .and(detection_gap::subject_id.eq(&subject.id));
        let mut found = detection_gap::table
            .filter(detection_gap::guild_id.eq(&self.context.guild_id))
            .order((detection_gap::observed_at.desc(), detection_gap::id.desc()))
            .limit(MAX_OPENING_GAPS)
            .select(Gap::as_select())
            .into_boxed();

        found = match member {
            Some(member) => {
                found.filter(is_about.or(detection_gap::member_id.is_not_distinct_from(member)))
            }
            None => found.filter(is_about),
        };

        found.load(self.connection).await
    }

    async fn attach(&mut self, case: &Case, plan: &Plan<'_>) -> QueryResult<()> {
        use detection_case_signal as link;

        let links: Vec<_> = plan
            .weighted
            .iter()
            .map(|signal| {
                (
                    link::guild_id.eq(&self.context.guild_id),
                    link::case_id.eq(case.id),
                    link::signal_id.eq(signal.id),
                    link::flow_id.eq(&plan.flow.id),
                    link::weight.eq(signal.weight as i32),
                    link::attached_at.eq(self.context.now),
                )
            })
            .collect();

        diesel::insert_into(link::table)
            .values(links)
            .execute(self.connection)
            .await?;
        let ids: Vec<_> = plan.weighted.iter().map(|signal| signal.id).collect();
        self.mark_used(plan.flow, &ids).await?;

        let actor = Actor::flow(&plan.flow.id);
        for (signal, weighted) in plan.counted.iter().zip(&plan.weighted) {
            let data = json!({
                "signal_id": signal.id,
                "kind": signal.kind,
                "source": signal.source.name(),
                "producer": signal.producer,
                "confidence": json_number(signal.confidence),
                "fallback": signal.fallback,
                "weight": weighted.weight,
                "expires_at": iso(signal.expires_at),
            });

            let kind = DetectionCaseEventType::SignalAttached;
            self.write_event(case, kind, &actor, data).await?;
        }

        Ok(())
    }

    /// Saves what a level decided, and what becomes of earlier proposals.
    async fn decide(&mut self, case: &Case, decision: &Decision) -> QueryResult<()> {
        let proposed = [DetectionActionStatus::Proposed];
        let cancelled = if decision.replaces_proposals {
            self.cancel(case.id, &proposed).await?
        } else {
            Vec::new()
        };
        let actor = Actor::flow(&case.flow_id);
        let approved = match &decision.approved {
            Some(signal_ids) => self.approve(case.id, &actor, signal_ids).await?,
            None => Vec::new(),
        };
        let mode = json!(decision.mode);
        let added = (decision.level_score, mode, &decision.actions[..]);

        self.add_actions(case, added, approved, cancelled).await
    }

    /// Lets what a case proposed run, for all of the signals given.
    pub async fn approve(
        &mut self,
        case_id: i32,
        actor: &Actor,
        signal_ids: &[i32],
    ) -> QueryResult<Vec<i32>> {
        diesel::update(detection_action::table)
            .filter(detection_action::guild_id.eq(&self.context.guild_id))
            .filter(detection_action::case_id.eq(case_id))
            .filter(detection_action::status.eq(DetectionActionStatus::Proposed))
            .set((
                detection_action::status.eq(DetectionActionStatus::Pending),
                detection_action::decided_by_type.eq(actor.kind),
                detection_action::decided_by_id.eq(&actor.id),
                detection_action::signal_ids.eq(signal_ids),
            ))
            .returning(detection_action::id)
            .get_results(self.connection)
            .await
    }

    async fn add_actions(
        &mut self,
        case: &Case,
        (level_score, mode, actions): (i64, Value, &[PlannedAction]),
        approved: Vec<i32>,
        cancelled: Vec<i32>,
    ) -> QueryResult<()> {
        let actor = Actor::flow(&case.flow_id);
        let guild_id = &self.context.guild_id;
        let table = CountedTable::DetectionAction;
        let ids = next_ids(self.connection, guild_id, table, actions.len() as i32).await?;
        let mut added = Vec::new();
        for (id, action) in ids.zip(actions) {
            let mut kinds = DetectionActionType::ALL
                .iter()
                .filter(|kind| kind.name() == action.step.kind());

            // Steps that only decide never get here.
            let Some(kind) = kinds.next() else {
                continue;
            };

            let params = action_params(&action.step);
            let status = if action.is_proposed {
                DetectionActionStatus::Proposed
            } else {
                DetectionActionStatus::Pending
            };
            let size = ACTION_BYTES + json_bytes(&params);
            diesel::insert_into(detection_action::table)
                .values((
                    detection_action::guild_id.eq(guild_id),
                    detection_action::id.eq(id),
                    detection_action::case_id.eq(case.id),
                    detection_action::flow_id.eq(&case.flow_id),
                    detection_action::level_score.eq(level_score as i32),
                    detection_action::position.eq(action.position as i32),
                    detection_action::type_.eq(kind),
                    detection_action::params.eq(params),
                    detection_action::status.eq(status),
                    detection_action::signal_ids.eq(&action.signal_ids),
                    detection_action::decided_by_type.eq(actor.kind),
                    detection_action::decided_by_id.eq(&actor.id),
                    detection_action::created_at.eq(self.context.now),
                    detection_action::size.eq(size),
                ))
                .execute(self.connection)
                .await?;
            self.used_bytes += i64::from(size);
            added.push(json!({ "id": id, "type": kind.name(), "status": status.name() }));
        }

        let data = json!({
            "level_score": level_score,
            "mode": mode,
            "actions": added,
            "approved": approved,
            "cancelled": cancelled,
        });

        self.write_event(case, DetectionCaseEventType::ActionsDecided, &actor, data)
            .await
    }

    /// Queues what a flow does once a moderator gave their verdict.
    pub async fn queue_verdict(&mut self, case: &Case, is_confirmed: bool) -> QueryResult<()> {
        let Some(flow) = self.context.flow(&case.flow_id) else {
            return Ok(());
        };

        let signals = self.attached(case.id).await?;
        let now = self.context.now;
        let analysis = flow.analyze();
        let steps = if is_confirmed {
            &analysis.confirmed
        } else {
            &analysis.false_positive
        };
        let actions = with_outside(now, |outside| {
            let now = now.as_millisecond();
            plan_verdict(flow, steps, case.score.into(), &signals, now, outside)
        });
        if actions.is_empty() {
            return Ok(());
        }

        let added = (0, json!("automatic"), &actions[..]);

        self.add_actions(case, added, Vec::new(), Vec::new()).await
    }

    /// Notes what wasn't checked, unless the case says so already.
    async fn note_once(&mut self, case: &Case, flow: &Flow, notes: Vec<Note>) -> QueryResult<()> {
        use detection_case_event as event;

        if notes.is_empty() {
            return Ok(());
        }

        let known: Vec<Option<String>> = event::table
            .filter(event::guild_id.eq(&self.context.guild_id))
            .filter(event::case_id.eq(case.id))
            .filter(event::type_.eq(DetectionCaseEventType::CoverageGap))
            .select(sql::<Nullable<Text>>(r#""data"->>'input'"#))
            .load(self.connection)
            .await?;

        let known: HashSet<_> = known.into_iter().flatten().collect();
        let producer = format!("flow:{}", flow.id);
        for (input, reason) in notes {
            if !known.contains(&input) {
                let now = self.context.now;
                self.write_gap(case, (&input, reason), &producer, now)
                    .await?;
            }
        }

        Ok(())
    }

    /// Keeps signals from counting in a flow again.
    async fn mark_used(&mut self, flow: &Flow, ids: &[i32]) -> QueryResult<()> {
        if ids.is_empty() {
            return Ok(());
        }

        sql_query(
            r#"UPDATE "DetectionSignal" SET used_by_flows = array_append(used_by_flows, $1)
                WHERE guild_id = $2 AND id = ANY($3)"#,
        )
        .bind::<Text, _>(&flow.id)
        .bind::<Text, _>(&self.context.guild_id)
        .bind::<Array<Integer>, _>(ids)
        .execute(self.connection)
        .await
        .map(drop)
    }

    /// Passes signals on to a flow, which gets them whatever it listens to.
    async fn mark_routed(&mut self, flow_id: &str, ids: &[i32]) -> QueryResult<()> {
        sql_query(
            r#"UPDATE "DetectionSignal"
                SET routed_to = array_append(routed_to, $1), route_hops = route_hops + 1
                WHERE guild_id = $2 AND id = ANY($3)"#,
        )
        .bind::<Text, _>(flow_id)
        .bind::<Text, _>(&self.context.guild_id)
        .bind::<Array<Integer>, _>(ids)
        .execute(self.connection)
        .await
        .map(drop)
    }

    /// Notes new gaps on the open cases that they're about.
    pub async fn note_gaps(&mut self, gaps: &[ReportedGap]) -> QueryResult<()> {
        for gap in gaps {
            let subject = &gap.subject;
            let is_about = detection_case::subject_type
                .eq(subject_type(subject.kind))
                .and(detection_case::subject_id.eq(&subject.id));
            let mut found = detection_case::table
                .filter(detection_case::guild_id.eq(&self.context.guild_id))
                .filter(detection_case::status.eq(DetectionCaseStatus::Open))
                .select(Case::as_select())
                .into_boxed();
            found = match &subject.member_id {
                Some(member) => found
                    .filter(is_about.or(detection_case::member_id.is_not_distinct_from(member))),
                None => found.filter(is_about),
            };
            let cases: Vec<Case> = found.load(self.connection).await?;

            for case in cases {
                if case.is_about(&self.context.case_subject(&case).of(subject)) {
                    let about = (gap.input.as_str(), gap.reason);
                    self.write_gap(&case, about, &gap.producer, gap.observed_at)
                        .await?;
                }
            }
        }

        Ok(())
    }

    // Moving a case to another flow.

    /// Moves a case where a level sent it, or notes why it stays.
    async fn route(
        &mut self,
        mut pass: Pass<'w>,
        flow: &'w Flow,
        case: Case,
        target_id: &str,
    ) -> QueryResult<Pass<'w>> {
        let actor = Actor::flow(&flow.id);
        let target = self.context.running_flow(target_id);
        let moved = match target {
            // Routes never lead back to where they came from, so this ends.
            Some(target) => Box::pin(self.move_case(&case, target, &actor, false)).await?,
            None => Err(MoveRefusal::Off),
        };
        let refusal = match moved {
            Ok((closed, moved)) => {
                for result in &mut pass.cases {
                    result.status = closed.status;
                    result.alerts_band = None;
                }

                pass.cases.extend(moved.cases);
                pass.follow_ups.extend(moved.follow_ups);
                pass.unrouted.extend(moved.unrouted);
                pass.full.extend(moved.full);

                return Ok(pass);
            }
            Err(refusal) => refusal,
        };

        // Another signal mustn't let the level act on a case that was meant to leave.
        diesel::update(detection_case::table)
            .filter(detection_case::guild_id.eq(&self.context.guild_id))
            .filter(detection_case::id.eq(case.id))
            .set(detection_case::held_level.eq(case.level_score))
            .execute(self.connection)
            .await?;
        let name = self.context.flow(target_id).map(|flow| &flow.name);
        let data = json!({
            "to_flow": target_id, "to_flow_name": name, "why": refusal.key(),
        });
        self.write_event(&case, DetectionCaseEventType::MoveRefused, &actor, data)
            .await?;

        match (refusal, target) {
            (MoveRefusal::Off, _) => pass.unrouted.push(flow),
            (MoveRefusal::QueueFull, Some(target)) => pass.full.push(target),
            _ => {}
        }

        Ok(pass)
    }

    /// Moves an open case to another flow, if that flow would take it. Returns the case it was,
    /// and what became of it.
    pub async fn move_case(
        &mut self,
        case: &Case,
        target: &'w Flow,
        actor: &Actor,
        is_by_hand: bool,
    ) -> QueryResult<Result<(Case, Pass<'w>), MoveRefusal>> {
        // Splitting a member's case into one for each message, or the other way around, would only
        // move half of it.
        let from = self.context.flow(&case.flow_id);
        if from.is_some_and(|from| from.case_subject != target.case_subject) {
            return Ok(Err(MoveRefusal::Differs));
        }

        let moving: Vec<SignalId> = sql_query(
            r#"SELECT signal.id FROM "DetectionCaseSignal" link
                JOIN "DetectionSignal" signal
                    ON signal.guild_id = link.guild_id AND signal.id = link.signal_id
                WHERE link.guild_id = $1 AND link.case_id = $2 AND signal.expires_at > $3
                    AND NOT ($4 = ANY(signal.used_by_flows))"#,
        )
        .bind::<Text, _>(&self.context.guild_id)
        .bind::<Integer, _>(case.id)
        .bind::<Timestamptz, _>(self.context.now)
        .bind::<Text, _>(&target.id)
        .load(self.connection)
        .await?;

        let moving: Vec<_> = moving.into_iter().map(|signal| signal.id).collect();
        if moving.is_empty() {
            return Ok(Err(MoveRefusal::AlreadyUsed));
        }

        let arriving = Arriving {
            signal_ids: moving.clone(),
            must_wait: is_by_hand || case.waits_for_review,
            frees_place: true,
            must_open: false,
        };

        let plan = self.plan(target, case.subject(), arriving).await?;
        match &plan.evaluation {
            Evaluation::Refused { .. } => return Ok(Err(MoveRefusal::QueueFull)),
            Evaluation::Change(_)
                if plan
                    .counted
                    .iter()
                    .any(|signal| moving.contains(&signal.id)) => {}
            _ => return Ok(Err(MoveRefusal::NotTaken)),
        }

        self.mark_routed(&target.id, &moving).await?;
        let cancelled = self
            .cancel(case.id, &[DetectionActionStatus::Proposed])
            .await?;
        let data = json!({ "cancelled": cancelled, "to_flow": target.id });
        let status = DetectionCaseStatus::AutoResolved;
        let reason = DetectionCloseReason::Routed;
        let closed = self.close(case, status, reason, actor, data).await?;
        let pass = Box::pin(self.commit(plan)).await?;

        // A change always has a case.
        let Some(arrived) = pass.cases.first().map(|arrived| arrived.case_id) else {
            return Ok(Err(MoveRefusal::NotTaken));
        };

        let kind = DetectionCaseEventType::Moved;
        let data = json!({
            "to_case": arrived, "to_flow": target.id, "to_flow_name": target.name,
        });
        self.write_event(&closed, kind, actor, data).await?;

        if let Some(opened) = self.case(arrived).await? {
            let data = json!({
                "from_case": case.id, "from_flow": case.flow_id, "from_flow_name": case.flow_name,
            });
            self.write_event(&opened, kind, actor, data).await?;
        }

        Ok(Ok((closed, pass)))
    }

    // Daily totals of each flow's cases, and of the kinds that moderators decided on.

    async fn write_totals(&mut self) -> QueryResult<()> {
        let Totals {
            flows,
            mut kinds,
            moves,
        } = std::mem::take(&mut self.totals);
        let guild_id = &self.context.guild_id;
        for ((flow_id, day), (name, counts)) in flows {
            let list = |write: &dyn Fn(&str) -> String| {
                let columns = FLOW_COLUMNS.iter().map(|column| write(column));
                columns.collect::<Vec<_>>().join(", ")
            };
            let values = (6..6 + FLOW_COLUMNS.len()).map(|number| format!("${number}"));
            let statement = format!(
                r#"INSERT INTO "DetectionFlowDay" (guild_id, flow_id, day, flow_name, size, {})
                    VALUES ($1, $2, $3, $4, $5, {})
                    ON CONFLICT (guild_id, flow_id, day)
                    DO UPDATE SET flow_name = excluded.flow_name, {}
                    RETURNING xmax = 0 AS is_new"#,
                list(&str::to_owned),
                values.collect::<Vec<_>>().join(", "),
                list(&|column| format!(
                    r#"{column} = "DetectionFlowDay".{column} + excluded.{column}"#
                )),
            );

            let mut insert = sql_query(statement)
                .into_boxed::<Pg>()
                .bind::<Text, _>(guild_id)
                .bind::<Text, _>(flow_id)
                .bind::<Text, _>(day)
                .bind::<Text, _>(name)
                .bind::<Integer, _>(FLOW_DAY_BYTES);

            for column in FLOW_COLUMNS {
                let count = counts.get(column).copied().unwrap_or_default();
                insert = insert.bind::<Integer, _>(count);
            }

            let row: Written = insert.get_result(self.connection).await?;
            self.used_bytes += i64::from(row.is_new) * i64::from(FLOW_DAY_BYTES);
        }

        for (case, day, from, to, case_kinds) in moves {
            // A day that isn't kept any more has nothing to change.
            let from = from.column();
            let column = to.column();
            let changed = sql_query(format!(
                r#"UPDATE "DetectionFlowDay" SET {from} = {from} - 1, {column} = {column} + 1
                    WHERE guild_id = $1 AND flow_id = $2 AND day = $3 AND {from} > 0"#
            ))
            .bind::<Text, _>(guild_id)
            .bind::<Text, _>(case)
            .bind::<Text, _>(&day)
            .execute(self.connection)
            .await?;

            if changed > 0 && to.is_verdict() {
                kinds.push((day, to, case_kinds));
            }
        }

        let mut verdicts: BTreeMap<(String, String), [i32; 2]> = BTreeMap::new();
        for (day, outcome, case_kinds) in kinds {
            for kind in case_kinds {
                let counts = verdicts.entry((kind, day.clone())).or_default();
                counts[usize::from(outcome == Outcome::FalsePositive)] += 1;
            }
        }

        for ((kind, day), [confirmed, false_positive]) in verdicts {
            let row: Written = sql_query(
                r#"INSERT INTO "DetectionKindDay"
                        (guild_id, kind, day, confirmed, false_positive, size)
                    VALUES ($1, $2, $3, $4, $5, $6)
                    ON CONFLICT (guild_id, kind, day) DO UPDATE SET
                        confirmed = "DetectionKindDay".confirmed + excluded.confirmed,
                        false_positive =
                            "DetectionKindDay".false_positive + excluded.false_positive
                    RETURNING xmax = 0 AS is_new"#,
            )
            .bind::<Text, _>(guild_id)
            .bind::<Text, _>(kind)
            .bind::<Text, _>(day)
            .bind::<Integer, _>(confirmed)
            .bind::<Integer, _>(false_positive)
            .bind::<Integer, _>(KIND_DAY_BYTES)
            .get_result(self.connection)
            .await?;

            self.used_bytes += i64::from(row.is_new) * i64::from(KIND_DAY_BYTES);
        }

        Ok(())
    }
}

#[derive(QueryableByName)]
struct SignalId {
    #[diesel(sql_type = Integer)]
    id: i32,
}

/// Whether a row was added rather than changed. Only a changed one had a transaction before.
#[derive(QueryableByName)]
struct Written {
    #[diesel(sql_type = Bool)]
    is_new: bool,
}

/// Something that wasn't checked, as it's stored.
#[derive(Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_gap)]
struct Gap {
    producer: String,
    subject_type: DetectionSubjectType,
    subject_id: String,
    member_id: Option<String>,
    input: String,
    reason: DetectionGapReason,
    observed_at: Timestamp,
}

impl Gap {
    fn subject(&self) -> Subject {
        Subject {
            kind: subject_kind(self.subject_type),
            id: self.subject_id.clone(),
            member_id: self.member_id.clone(),
        }
    }
}

/// Whether some checks are left out by a condition.
fn has_conditions(scanning: &ContentAnalysis) -> bool {
    let signals = scanning.custom_signals.iter();
    let mut conditions = signals
        .filter(|signal| signal.enabled)
        .map(|signal| &signal.ask_when)
        .chain([&scanning.media_when])
        .chain(
            scanning
                .filter_bypass
                .enabled
                .then_some(&scanning.filter_bypass.ask_when),
        );

    conditions.any(|condition| !condition.is_empty())
}

/// How a case ended, as the daily totals count it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outcome {
    ClosedByItself,
    Confirmed,
    FalsePositive,
    Expired,
    Moved,
}

impl Outcome {
    fn column(self) -> &'static str {
        match self {
            Self::ClosedByItself => "closed_by_itself",
            Self::Confirmed => "confirmed",
            Self::FalsePositive => "false_positive",
            Self::Expired => "expired",
            Self::Moved => "moved",
        }
    }

    /// Whether a moderator decided it.
    fn is_verdict(self) -> bool {
        matches!(self, Self::Confirmed | Self::FalsePositive)
    }
}

fn outcome(case: &Case) -> Outcome {
    let is_by_moderator = case.closed_by_type == Some(DetectionActorType::Moderator);
    match (case.status, case.close_reason) {
        (DetectionCaseStatus::Confirmed, _) if is_by_moderator => Outcome::Confirmed,
        (DetectionCaseStatus::Dismissed, _) if is_by_moderator => Outcome::FalsePositive,
        (DetectionCaseStatus::Confirmed | DetectionCaseStatus::Dismissed, _) => {
            Outcome::ClosedByItself
        }
        (_, Some(DetectionCloseReason::Routed)) => Outcome::Moved,
        (DetectionCaseStatus::Expired, _) | (_, Some(DetectionCloseReason::OverflowClosed)) => {
            Outcome::Expired
        }
        _ => Outcome::ClosedByItself,
    }
}

const FLOW_COLUMNS: [&str; 12] = [
    "opened",
    "closed_by_itself",
    "confirmed",
    "false_positive",
    "expired",
    "moved",
    "reviewed_15m",
    "reviewed_1h",
    "reviewed_6h",
    "reviewed_1d",
    "reviewed_3d",
    "reviewed_later",
];

/// The column for how soon a moderator decided.
fn review_column(waited: i64) -> &'static str {
    const MINUTE: i64 = 60_000;
    match waited {
        waited if waited < 15 * MINUTE => "reviewed_15m",
        waited if waited < 60 * MINUTE => "reviewed_1h",
        waited if waited < 6 * 60 * MINUTE => "reviewed_6h",
        waited if waited < 24 * 60 * MINUTE => "reviewed_1d",
        waited if waited < 3 * 24 * 60 * MINUTE => "reviewed_3d",
        _ => "reviewed_later",
    }
}

pub fn utc_day(time: Timestamp) -> String {
    time.strftime("%Y-%m-%d").to_string()
}

/// A flow's name, and what to add to each of its columns.
type FlowTotals = (String, HashMap<&'static str, i32>);

/// What changed in a server's daily totals.
#[derive(Default)]
struct Totals {
    /// By flow and day.
    flows: BTreeMap<(String, String), FlowTotals>,
    /// The day, verdict and kinds of each case that a moderator decided.
    kinds: Vec<(String, Outcome, Vec<String>)>,
    /// Closed cases whose outcome changed: their flow, day, outcomes and kinds.
    moves: Vec<(String, String, Outcome, Outcome, Vec<String>)>,
}

impl Totals {
    fn add(&mut self, case: &Case, day: String, column: &'static str) {
        let key = (case.flow_id.clone(), day);
        let (name, counts) = self.flows.entry(key).or_default();
        name.clone_from(&case.flow_name);
        *counts.entry(column).or_default() += 1;
    }

    fn opened(&mut self, case: &Case) {
        self.add(case, utc_day(case.opened_at), "opened");
    }

    fn closed(&mut self, before: &Case, after: &Case, kinds: Vec<String>) {
        let to = outcome(after);
        if !before.is_open() {
            let from = outcome(before);

            // One that moved counts in the flow it moved to.
            if let Some(closed_at) = before.closed_at
                && from != to
                && from != Outcome::Moved
            {
                let day = utc_day(closed_at);
                self.moves
                    .push((after.flow_id.clone(), day, from, to, kinds));
            }

            return;
        }

        let closed_at = after.closed_at.unwrap_or(after.updated_at);
        let day = utc_day(closed_at);
        self.add(after, day.clone(), to.column());

        if to.is_verdict() {
            let waited = closed_at.as_millisecond() - after.opened_at.as_millisecond();
            self.add(after, day.clone(), review_column(waited));
            self.kinds.push((day, to, kinds));
        }
    }
}
