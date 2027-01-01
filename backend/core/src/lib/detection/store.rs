//! Takes in signals and verdicts, and reads cases.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, OptionalExtension, QueryDsl, QueryResult,
    SelectableHelper, result::Error as QueryError,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_config::{
    detection::{
        Flow, MAX_ROUTE_HOPS, MAX_SIGNAL_LIFETIME, SignalFacts, Source, Subject, SubjectKind,
    },
    tiers::Limit,
};
use repaint_database::{
    CountedTable, next_id,
    tables::{
        DetectionActionStatus, DetectionActionType, DetectionActorType, DetectionCaseEventType,
        DetectionCaseStatus, DetectionCloseReason, DetectionGapReason, DetectionSubjectType,
        DetectionUndoStatus, SignalSource, UsageKind, detection_action, detection_case,
        detection_case_event, detection_case_signal, detection_gap, detection_signal,
        plugin_notice, plugin_webhook,
    },
};
use serde_json::{Value, json};

use super::{
    Context,
    cases::{
        Actor, Arriving, Case, CaseResult, MoveRefusal, Pass, Work, json_bytes, millisecond,
        signal_source, subject_type,
    },
    skips::{self, SkippedMessage},
};
use crate::{
    app::App,
    lib::{
        error_log::{Problem, Report},
        handling::Failure,
        media::queries::usage,
        settings::GuildSettings,
        utils::{ChannelId, GuildId, MessageId, UserId},
        variables::iso,
    },
};

/// How far ahead a signal's time may be.
const MAX_CLOCK_SKEW: i64 = 5 * 60_000;
const MAX_EVIDENCE_BYTES: i32 = 8 * 1_024;
const MAX_CONTENT_BYTES: i32 = 32 * 1_024;
/// How full the storage may be for new signals to keep what was written.
const CONTENT_ROOM: f64 = 0.9;
const SIGNAL_BYTES: i32 = 512;
const GAP_BYTES: i32 = 256;

/// Who sends a signal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Producer {
    /// Repaint itself.
    Own(Source),
    /// A plugin app, by its ID.
    Plugin(String),
}

impl Producer {
    pub fn source(&self) -> Source {
        match self {
            Self::Own(source) => *source,
            Self::Plugin(_) => Source::Plugin,
        }
    }

    pub fn app_id(&self) -> Option<&str> {
        match self {
            Self::Own(_) => None,
            Self::Plugin(id) => Some(id),
        }
    }

    pub fn name(&self) -> String {
        match self {
            Self::Own(source) => signal_source(*source).name().to_lowercase(),
            Self::Plugin(id) => format!("plugin:{id}"),
        }
    }
}

/// Something that was noticed.
#[derive(Clone, Debug)]
pub struct NewSignal {
    pub kind: String,
    pub subject: Subject,
    pub channel_id: Option<String>,
    /// What else it involves.
    pub related: Vec<(SubjectKind, String)>,
    pub confidence: f64,
    /// Whether a lesser check stood in for the usual one.
    pub fallback: bool,
    /// Never holds anything a member wrote.
    pub evidence: Value,
    /// What was written, which only reviewers see.
    pub content: Option<Value>,
    pub observed_at: Option<Timestamp>,
    pub expires_at: Option<Timestamp>,
    /// What wasn't checked.
    pub gaps: Vec<(String, DetectionGapReason)>,
    /// The same signal sent again has the same one, and isn't counted twice.
    pub idempotency_key: Option<String>,
    /// Which version of its plugin app's kind it follows.
    pub kind_version: Option<i32>,
}

impl NewSignal {
    pub fn new(kind: impl Into<String>, subject: Subject, confidence: f64) -> Self {
        Self {
            kind: kind.into(),
            subject,
            channel_id: None,
            related: Vec::new(),
            confidence,
            fallback: false,
            evidence: json!({}),
            content: None,
            observed_at: None,
            expires_at: None,
            gaps: Vec::new(),
            idempotency_key: None,
            kind_version: None,
        }
    }
}

/// Something that couldn't be checked.
#[derive(Clone, Debug)]
pub struct NewGap {
    pub input: String,
    pub reason: DetectionGapReason,
    pub subject: Subject,
    pub observed_at: Option<Timestamp>,
}

/// The same, as it's stored.
#[derive(Clone, Debug)]
pub struct ReportedGap {
    pub input: String,
    pub reason: DetectionGapReason,
    pub subject: Subject,
    pub observed_at: Timestamp,
    pub producer: String,
}

/// What one check found, and what it couldn't look at.
#[derive(Clone, Debug, Default)]
pub struct Observation {
    pub signals: Vec<NewSignal>,
    pub gaps: Vec<NewGap>,
}

/// What became of a signal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SignalResult {
    Stored(i32),
    /// Without what was written, since the storage is nearly full.
    StoredWithoutContent(i32),
    Duplicate(i32),
    /// The storage is full.
    Refused,
    Rejected(&'static str),
    /// AI Auto Moderation is off.
    Disabled,
}

impl SignalResult {
    pub fn is_stored(&self) -> bool {
        matches!(self, Self::Stored(_) | Self::StoredWithoutContent(_))
    }
}

/// What became of an observation.
#[derive(Clone, Debug, Default)]
pub struct Submission {
    pub signals: Vec<SignalResult>,
    pub rejected_gaps: usize,
    pub cases: Vec<CaseResult>,
    /// The names of flows whose new cases had no room.
    pub full_flows: Vec<String>,
    /// The names of flows with a route to one that isn't running.
    pub unrouted_flows: Vec<String>,
    pub is_storage_full: bool,
}

/// What became of a moderator's flag.
#[derive(Debug)]
pub enum FlagResult {
    Flagged {
        case_id: i32,
        cases: Vec<CaseResult>,
    },
    Off,
    NoFlow,
    QueueFull,
    StorageFull,
    Rejected,
}

/// What became of moving a case by hand.
#[derive(Debug)]
pub enum MoveResult {
    Moved {
        case_id: i32,
        member_id: Option<String>,
        cases: Vec<CaseResult>,
    },
    Refused(MoveRefusal),
    NotFound,
    AlreadyClosed,
}

/// What a moderator confirms, by what they were shown.
#[derive(Clone, Debug)]
pub enum Confirmation {
    DeletionsOnly,
    /// With the signals whose text they saw.
    Full(HashSet<i32>),
}

/// What became of a verdict.
#[derive(Debug)]
pub enum ReviewResult {
    Reviewed(Case),
    AlreadyClosed(Case),
    NotFound,
    /// Something joined the case that the moderator hasn't seen.
    Changed,
}

/// A signal in a case.
#[derive(Clone, Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_signal)]
pub struct StoredSignal {
    pub id: i32,
    pub source: SignalSource,
    pub producer: String,
    pub plugin_app_id: Option<String>,
    pub kind: String,
    pub subject_type: DetectionSubjectType,
    pub subject_id: String,
    pub member_id: Option<String>,
    pub channel_id: Option<String>,
    pub related: Value,
    pub confidence: f64,
    pub fallback: bool,
    pub evidence: Value,
    pub content: Option<Value>,
    pub content_removed_at: Option<Timestamp>,
    pub observed_at: Timestamp,
    pub expires_at: Timestamp,
    pub plugin_kind_version: Option<i32>,
    pub created_at: Timestamp,
}

impl StoredSignal {
    /// Whether text is kept. A message with only files keeps an empty one beside their links.
    pub fn has_content(&self) -> bool {
        let content = self.content.as_ref();
        content.is_some_and(|content| content["text"] != "")
    }
}

/// An entry of a case's history.
#[derive(Clone, Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_case_event)]
pub struct CaseEvent {
    pub id: i32,
    pub type_: DetectionCaseEventType,
    pub actor_type: DetectionActorType,
    pub actor_id: Option<String>,
    pub status: DetectionCaseStatus,
    pub score: i32,
    pub band: i32,
    pub data: Value,
    pub created_at: Timestamp,
}

/// Something a case does.
#[derive(Clone, Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_action)]
pub struct Action {
    pub id: i32,
    pub case_id: i32,
    pub flow_id: String,
    pub level_score: i32,
    pub position: i32,
    pub type_: DetectionActionType,
    pub params: Value,
    pub status: DetectionActionStatus,
    pub signal_ids: Option<Vec<i32>>,
    pub decided_by_type: DetectionActorType,
    pub decided_by_id: Option<String>,
    pub created_at: Timestamp,
    pub started_at: Option<Timestamp>,
    pub completed_at: Option<Timestamp>,
    pub infraction_id: Option<i32>,
    pub error_code: Option<String>,
    pub undo_status: Option<DetectionUndoStatus>,
    pub undo_requested_by: Option<String>,
    pub undone_at: Option<Timestamp>,
}

/// Everything about a case.
#[derive(Clone, Debug)]
pub struct CaseDetail {
    pub case: Case,
    /// With the weight each joined with.
    pub signals: Vec<(StoredSignal, i32)>,
    pub events: Vec<CaseEvent>,
    pub actions: Vec<Action>,
}

impl CaseDetail {
    /// What wasn't checked, each once.
    pub fn gaps(&self) -> Vec<(String, DetectionGapReason)> {
        let mut gaps = Vec::new();
        for event in &self.events {
            if event.type_ != DetectionCaseEventType::CoverageGap {
                continue;
            }
            let reason = event.data["reason"].as_str();
            let mut reasons = DetectionGapReason::ALL.iter();
            let reason = reasons.find(|known| Some(known.name()) == reason);
            if let (Some(input), Some(reason)) = (event.data["input"].as_str(), reason) {
                let gap = (input.to_owned(), *reason);
                if !gaps.contains(&gap) {
                    gaps.push(gap);
                }
            }
        }
        gaps
    }
}

/// Whether something of a signal is shown to nobody.
pub fn is_withheld(evidence: &Value) -> bool {
    let images = evidence.get("images");
    evidence.get("withheld").is_some()
        || images.is_some_and(|images| images != "cleared") && evidence["linked"] != true
}

/// Why a case can't be confirmed after seeing only some of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Blocker {
    /// It has images, which only its alert shows.
    Media,
    Withheld,
    /// Text that was kept once and isn't any more.
    Removed,
    Unseen,
}

pub fn confirm_blocker<'s>(
    signals: impl Iterator<Item = &'s StoredSignal> + Clone,
    shown: &HashSet<i32>,
) -> Option<Blocker> {
    let any = |test: &dyn Fn(&StoredSignal) -> bool| signals.clone().any(test);
    if any(&|signal| signal.evidence.get("images").is_some()) {
        Some(Blocker::Media)
    } else if any(&|signal| is_withheld(&signal.evidence)) {
        Some(Blocker::Withheld)
    } else if any(&|signal| signal.content_removed_at.is_some()) {
        Some(Blocker::Removed)
    } else if any(&|signal| signal.has_content() && !shown.contains(&signal.id)) {
        Some(Blocker::Unseen)
    } else {
        None
    }
}

/// Loads a case's signals, oldest first.
pub async fn load_signals(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    case_id: i32,
) -> QueryResult<Vec<(StoredSignal, i32)>> {
    use detection_case_signal as link;
    use detection_signal as signal;

    link::table
        .inner_join(
            signal::table.on(signal::guild_id
                .eq(link::guild_id)
                .and(signal::id.eq(link::signal_id))),
        )
        .filter(link::guild_id.eq(guild_id))
        .filter(link::case_id.eq(case_id))
        .order((signal::observed_at, signal::id))
        .select((StoredSignal::as_select(), link::weight))
        .load(connection)
        .await
}

pub async fn load_case(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    case_id: i32,
) -> QueryResult<Option<CaseDetail>> {
    use detection_action as action;
    use detection_case_event as event;

    let case = detection_case::table
        .find((guild_id, case_id))
        .select(Case::as_select())
        .first(connection)
        .await
        .optional()?;
    let Some(case) = case else {
        return Ok(None);
    };
    Ok(Some(CaseDetail {
        case,
        signals: load_signals(connection, guild_id, case_id).await?,
        events: event::table
            .filter(event::guild_id.eq(guild_id))
            .filter(event::case_id.eq(case_id))
            .order((event::created_at, event::id))
            .select(CaseEvent::as_select())
            .load(connection)
            .await?,
        actions: action::table
            .filter(action::guild_id.eq(guild_id))
            .filter(action::case_id.eq(case_id))
            .order((action::created_at, action::position, action::id))
            .select(Action::as_select())
            .load(connection)
            .await?,
    }))
}

impl App {
    pub fn report_dropped_notices(&self, guild_id: GuildId) {
        let operation = "Drop the oldest notices waiting for plugin apps.";
        let report = Report::new(guild_id, Problem::PluginWebhookFailing, operation);
        self.errors.record(report);
    }

    /// Stores what a check found, and lets the flows that listen decide on it. `facts` has what
    /// was known about each signal.
    pub async fn store_observation(
        &self,
        settings: &Arc<GuildSettings>,
        producer: &Producer,
        observation: &Observation,
        facts: &[Option<SignalFacts>],
    ) -> Result<Submission, Failure> {
        if !settings.data.detection.enabled {
            return Ok(Submission {
                signals: vec![SignalResult::Disabled; observation.signals.len()],
                ..Submission::default()
            });
        }
        change_cases!(self, settings, |work| {
            // A case past its age takes no place any more, and no new signals.
            work.expire_overdue().await?;
            let mut done = Submission::default();
            let (signals, mut gaps) =
                store_signals(work, producer, &observation.signals, facts, &mut done).await?;
            gaps.extend(store_gaps(work, producer, &observation.gaps, &mut done).await?);
            work.note_gaps(&gaps).await?;

            let context = work.context;
            let mut first: Vec<(&Flow, Subject)> = Vec::new();
            for flow in context.running_flows() {
                for (signal, source) in &signals {
                    let settings = context.detection().signals.get(&signal.kind);
                    let is_off = settings.is_some_and(|settings| !settings.enabled);
                    if !is_off && flow.listens_to(*source, &signal.kind) {
                        add_work(&mut first, flow, flow.case_subject.of(&signal.subject));
                    }
                }
            }
            evaluate_all(work, first, &mut done).await?;
            Ok(done)
        })
    }

    /// Opens a case in a flow for a moderator's flag.
    pub async fn store_flag(
        &self,
        settings: &Arc<GuildSettings>,
        flow_id: &str,
        signal: NewSignal,
        facts: Option<SignalFacts>,
    ) -> Result<FlagResult, Failure> {
        if !settings.data.detection.enabled {
            return Ok(FlagResult::Off);
        }
        // Set before rolling back, so that nothing of a refused flag stays.
        let mut refusal = None;
        let flagged = change_cases!(self, settings, |work| {
            work.expire_overdue().await?;
            let Some(flow) = work.context.running_flow(flow_id) else {
                return Ok(FlagResult::NoFlow);
            };
            let mut done = Submission::default();
            let producer = Producer::Own(Source::Report);
            let subject = flow.case_subject.of(&signal.subject);
            store_signals(work, &producer, &[signal], &[facts], &mut done).await?;
            let id = match done.signals.first() {
                Some(SignalResult::Stored(id) | SignalResult::StoredWithoutContent(id)) => *id,
                Some(SignalResult::Refused) => {
                    refusal = Some(FlagResult::StorageFull);
                    return Err(QueryError::RollbackTransaction);
                }
                _ => {
                    refusal = Some(FlagResult::Rejected);
                    return Err(QueryError::RollbackTransaction);
                }
            };
            // Only the flow they chose gets it.
            diesel::update(detection_signal::table.find((&work.context.guild_id, id)))
                .set(detection_signal::routed_to.eq(vec![flow_id]))
                .execute(work.connection)
                .await?;
            let arriving = Arriving {
                signal_ids: vec![id],
                must_wait: true,
                must_open: true,
                ..Arriving::default()
            };
            let pass = work.evaluate(flow, subject, arriving).await?;
            let open = pass
                .cases
                .iter()
                .rfind(|case| case.status == DetectionCaseStatus::Open);
            let Some(case_id) = open.or(pass.cases.first()).map(|case| case.case_id) else {
                refusal = Some(if pass.is_refused {
                    FlagResult::QueueFull
                } else {
                    FlagResult::Rejected
                });
                return Err(QueryError::RollbackTransaction);
            };
            let next = pass.follow_ups.clone();
            merge_pass(&mut done, flow, pass);
            evaluate_all(work, next, &mut done).await?;
            Ok(FlagResult::Flagged {
                case_id,
                cases: done.cases,
            })
        });
        match refusal {
            Some(refusal) => Ok(refusal),
            None => flagged,
        }
    }

    /// Stops a signal from counting, and returns the open cases it was in.
    pub async fn withdraw_signal(
        &self,
        settings: &Arc<GuildSettings>,
        producer: &Producer,
        idempotency_key: &str,
    ) -> Result<Vec<i32>, Failure> {
        use detection_case_signal as link;
        use detection_signal as signal;

        change_cases!(self, settings, |work| {
            let (guild_id, now) = (&work.context.guild_id, work.context.now);
            let found: Option<i32> = diesel::update(signal::table)
                .filter(signal::guild_id.eq(guild_id))
                .filter(signal::producer.eq(producer.name()))
                .filter(signal::idempotency_key.eq(idempotency_key))
                .filter(signal::expires_at.gt(now))
                .set(signal::expires_at.eq(now))
                .returning(signal::id)
                .get_result(work.connection)
                .await
                .optional()?;
            let Some(id) = found else {
                return Ok(Vec::new());
            };
            let linked = link::table
                .filter(link::guild_id.eq(guild_id))
                .filter(link::signal_id.eq(id))
                .select(link::case_id);
            let cases: Vec<Case> = detection_case::table
                .filter(detection_case::guild_id.eq(guild_id))
                .filter(detection_case::id.eq_any(linked))
                .filter(detection_case::status.eq(DetectionCaseStatus::Open))
                .select(Case::as_select())
                .load(work.connection)
                .await?;
            for case in &cases {
                work.refresh(case).await?;
            }
            Ok(cases.iter().map(|case| case.id).collect())
        })
    }

    /// Moves a case to another flow for a moderator.
    pub async fn store_move(
        &self,
        settings: &Arc<GuildSettings>,
        case_id: i32,
        flow_id: &str,
        moderator_id: UserId,
    ) -> Result<MoveResult, Failure> {
        change_cases!(self, settings, |work| {
            let Some(case) = work.case(case_id).await? else {
                return Ok(MoveResult::NotFound);
            };
            if !case.is_open() {
                return Ok(MoveResult::AlreadyClosed);
            }
            let target = work.context.running_flow(flow_id);
            let Some(target) = target.filter(|target| target.id != case.flow_id) else {
                return Ok(MoveResult::Refused(MoveRefusal::Off));
            };
            let actor = Actor::moderator(moderator_id);
            let pass = match work.move_case(&case, target, &actor, true).await? {
                Ok((_, pass)) => pass,
                Err(refusal) => return Ok(MoveResult::Refused(refusal)),
            };
            let Some(arrived) = pass.cases.first().cloned() else {
                return Ok(MoveResult::Refused(MoveRefusal::NotTaken));
            };
            let arrived_id = arrived.case_id;
            let left = CaseResult {
                case_id: case.id,
                ..arrived
            };
            let mut cases = vec![left];
            cases.extend(pass.cases);
            Ok(MoveResult::Moved {
                case_id: arrived_id,
                member_id: case.member_id,
                cases,
            })
        })
    }

    /// Takes a moderator's verdict on a case: whether its member did something wrong.
    pub async fn store_verdict(
        &self,
        settings: &Arc<GuildSettings>,
        case_id: i32,
        moderator_id: UserId,
        is_confirmed: bool,
        confirmation: Option<&Confirmation>,
    ) -> Result<ReviewResult, Failure> {
        change_cases!(self, settings, |work| {
            let Some(case) = work.case(case_id).await? else {
                return Ok(ReviewResult::NotFound);
            };
            let is_reviewable = matches!(
                case.status,
                DetectionCaseStatus::Open | DetectionCaseStatus::AutoResolved
            );
            if !is_reviewable {
                return Ok(ReviewResult::AlreadyClosed(case));
            }
            let guild_id = &work.context.guild_id;
            let signals = load_signals(work.connection, guild_id, case_id).await?;
            let confirmation = confirmation.filter(|_| is_confirmed);
            let only_deletes = matches!(confirmation, Some(Confirmation::DeletionsOnly));
            // This goes by the case as it is now, since something unseen may have joined.
            if let Some(confirmation) = confirmation {
                let none = HashSet::new();
                let shown = match confirmation {
                    Confirmation::DeletionsOnly => &none,
                    Confirmation::Full(shown) => shown,
                };
                let blocker = confirm_blocker(signals.iter().map(|(signal, _)| signal), shown);
                if blocker == Some(Blocker::Media) || (blocker.is_some() && !only_deletes) {
                    return Ok(ReviewResult::Changed);
                }
            }

            let moderator = Actor::moderator(moderator_id);
            let (status, data) = if is_confirmed {
                let data = confirm_actions(work, case_id, &moderator, &signals, only_deletes);
                (DetectionCaseStatus::Confirmed, data.await?)
            } else {
                let data = dismiss_actions(work, case_id, &moderator).await?;
                (DetectionCaseStatus::Dismissed, data)
            };
            let reason = DetectionCloseReason::Reviewed;
            let closed = work.close(&case, status, reason, &moderator, data).await?;
            work.queue_verdict(&closed, is_confirmed).await?;
            Ok(ReviewResult::Reviewed(closed))
        })
    }

    pub async fn load_case(
        &self,
        settings: &GuildSettings,
        case_id: i32,
    ) -> Result<Option<CaseDetail>, Failure> {
        let mut connection = self.database.get().await?;
        Ok(load_case(&mut connection, &settings.id.to_string(), case_id).await?)
    }

    pub async fn count_open_cases(&self, settings: &GuildSettings) -> Result<i64, Failure> {
        let mut connection = self.database.get().await?;
        let count = detection_case::table
            .filter(detection_case::guild_id.eq(settings.id.to_string()))
            .filter(detection_case::status.eq(DetectionCaseStatus::Open))
            .count()
            .get_result(&mut connection);
        Ok(count.await?)
    }

    /// Lists messages that weren't checked. Returns whether some didn't fit in the storage.
    pub async fn store_skips(
        &self,
        settings: &Arc<GuildSettings>,
        skipped: &[SkippedMessage],
    ) -> Result<bool, Failure> {
        if !settings.data.detection.enabled {
            return Ok(false);
        }
        change_cases!(self, settings, |work| {
            work.expire_overdue().await?;
            skips::record(work, skipped).await
        })
    }

    /// Takes messages off those lists.
    pub async fn remove_skips(
        &self,
        settings: &Arc<GuildSettings>,
        messages: &[(MessageId, UserId, ChannelId)],
    ) -> Result<(), Failure> {
        change_cases!(self, settings, |work| {
            skips::unlist(work, messages).await
        })
    }

    pub async fn detection_usage(&self, settings: &GuildSettings) -> Result<i64, Failure> {
        let mut connection = self.database.get().await?;
        Ok(usage(&mut connection, settings.id, UsageKind::Detection).await?)
    }
}

/// Runs flows over what's new for them, and over what they pass on.
async fn evaluate_all<'w>(
    work: &mut Work<'w>,
    mut next: Vec<(&'w Flow, Subject)>,
    done: &mut Submission,
) -> QueryResult<()> {
    for _ in 0..=MAX_ROUTE_HOPS {
        for (flow, subject) in std::mem::take(&mut next) {
            let pass = work.evaluate(flow, subject, Arriving::default()).await?;
            for (flow, subject) in &pass.follow_ups {
                add_work(&mut next, flow, subject.clone());
            }
            merge_pass(done, flow, pass);
        }
        if next.is_empty() {
            break;
        }
    }
    Ok(())
}

fn add_work<'w>(work: &mut Vec<(&'w Flow, Subject)>, flow: &'w Flow, subject: Subject) {
    let is_known =
        |(known, about): &(&Flow, Subject)| known.id == flow.id && about.is_same(&subject);
    if !work.iter().any(is_known) {
        work.push((flow, subject));
    }
}

fn merge_pass(done: &mut Submission, flow: &Flow, pass: Pass<'_>) {
    fn add(names: &mut Vec<String>, flow: &Flow) {
        if !names.contains(&flow.name) {
            names.push(flow.name.clone());
        }
    }
    if pass.is_refused {
        add(&mut done.full_flows, flow);
    }
    for flow in pass.full {
        add(&mut done.full_flows, flow);
    }
    for flow in pass.unrouted {
        add(&mut done.unrouted_flows, flow);
    }
    for case in pass.cases {
        let known = done
            .cases
            .iter_mut()
            .find(|known| known.case_id == case.case_id);
        match known {
            Some(known) => {
                *known = CaseResult {
                    is_new: case.is_new || known.is_new,
                    escalates: case.escalates || known.escalates,
                    alerts_band: case.alerts_band.or(known.alerts_band),
                    ..case
                }
            }
            None => done.cases.push(case),
        }
    }
}

/// A signal that may be stored.
struct Valid {
    observed_at: Timestamp,
    expires_at: Timestamp,
}

fn is_id(id: &str) -> bool {
    (17..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// Checks a signal before it's stored, or says what's wrong with it.
fn check(
    context: &Context,
    producer: &Producer,
    signal: &NewSignal,
) -> Result<Valid, &'static str> {
    let Some(kind) = context.known_kind(&signal.kind) else {
        return Err("The signal kind is unknown.");
    };
    if kind.source != producer.source() || kind.app_id.as_deref() != producer.app_id() {
        return Err("This producer can't send this signal kind.");
    }
    let subject = &signal.subject;
    if !is_id(&subject.id) {
        return Err("Invalid subject.id.");
    }
    if subject.member_id.as_deref().is_some_and(|id| !is_id(id)) {
        return Err("Invalid memberId.");
    }
    if signal.channel_id.as_deref().is_some_and(|id| !is_id(id)) {
        return Err("Invalid channelId.");
    }
    if !(0.0..=1.0).contains(&signal.confidence) {
        return Err("Invalid confidence.");
    }
    if !kind.subjects.contains(&subject.kind) {
        return Err("This signal kind can't be about that subject.");
    }
    match subject.kind {
        SubjectKind::Server if subject.id != context.guild_id => {
            return Err("A server signal must be about this server.");
        }
        SubjectKind::Member
            if subject
                .member_id
                .as_ref()
                .is_some_and(|member| *member != subject.id) =>
        {
            return Err("A member signal can't name a second member.");
        }
        SubjectKind::Message if subject.member_id.is_none() || signal.channel_id.is_none() => {
            return Err("A message signal needs the message's author and channel.");
        }
        _ => {}
    }

    let now = context.now.as_millisecond();
    let observed = signal.observed_at.unwrap_or(context.now).as_millisecond();
    if observed > now + MAX_CLOCK_SKEW {
        return Err("The observation time is in the future.");
    }
    let expires = signal.expires_at.map(Timestamp::as_millisecond);
    let expires = expires.unwrap_or(observed + kind.expires_after);
    let expires = expires.min(observed + MAX_SIGNAL_LIFETIME);
    if expires <= observed {
        return Err("The signal expires before it was observed.");
    }
    // It would take storage and never count. Repaint's own checks are never late.
    if producer.source() == Source::Plugin && expires <= now {
        return Err("The signal has already expired.");
    }
    if json_bytes(&signal.evidence) > MAX_EVIDENCE_BYTES {
        return Err("The evidence is too large.");
    }
    if let Some(content) = &signal.content
        && json_bytes(content) > MAX_CONTENT_BYTES
    {
        return Err("The content is too large.");
    }
    Ok(Valid {
        observed_at: millisecond(observed),
        expires_at: millisecond(expires),
    })
}

/// Stores signals, and returns those it did with their source, and what they say wasn't checked.
async fn store_signals(
    work: &mut Work<'_>,
    producer: &Producer,
    signals: &[NewSignal],
    facts: &[Option<SignalFacts>],
    done: &mut Submission,
) -> QueryResult<(Vec<(NewSignal, Source)>, Vec<ReportedGap>)> {
    use detection_signal as row;

    let context = work.context;
    let guild_id = &context.guild_id;
    let quota = context.limit(Limit::DetectionStorageBytes);
    let name = producer.name();
    let mut stored = Vec::new();
    let mut gaps = Vec::new();
    for (index, signal) in signals.iter().enumerate() {
        let valid = match check(context, producer, signal) {
            Ok(valid) => valid,
            Err(reason) => {
                done.signals.push(SignalResult::Rejected(reason));
                continue;
            }
        };
        if let Some(key) = &signal.idempotency_key {
            let known: Option<i32> = row::table
                .filter(row::guild_id.eq(guild_id))
                .filter(row::producer.eq(&name))
                .filter(row::idempotency_key.eq(key))
                .select(row::id)
                .first(work.connection)
                .await
                .optional()?;
            if let Some(id) = known {
                done.signals.push(SignalResult::Duplicate(id));
                continue;
            }
        }

        let mut signal = signal.clone();
        if signal.subject.kind == SubjectKind::Member {
            signal.subject.member_id = Some(signal.subject.id.clone());
        }
        let related = signal.related.iter();
        let related = related.map(|(kind, id)| json!({ "type": kind, "id": id }));
        let related = Value::Array(related.collect());
        let facts = facts.get(index).and_then(Option::as_ref);
        let facts = facts.map(|facts| json!(facts));
        let content_size = signal.content.as_ref().map_or(0, json_bytes);
        let base = SIGNAL_BYTES
            + json_bytes(&signal.evidence)
            + json_bytes(&related)
            + facts.as_ref().map_or(0, json_bytes);
        let with = |size: i32| work.used_bytes + i64::from(size);
        let has_room =
            content_size == 0 || with(base + content_size) as f64 <= quota as f64 * CONTENT_ROOM;
        let keeps_content = has_room && with(base + content_size) <= quota;
        if !keeps_content {
            done.is_storage_full = true;
            if content_size == 0 || with(base) > quota {
                done.signals.push(SignalResult::Refused);
                continue;
            }
        }
        let content_size = if keeps_content { content_size } else { 0 };
        let size = base + content_size;
        let id = next_id(work.connection, guild_id, CountedTable::DetectionSignal).await?;
        diesel::insert_into(row::table)
            .values((
                row::guild_id.eq(guild_id),
                row::id.eq(id),
                row::source.eq(signal_source(producer.source())),
                row::producer.eq(&name),
                row::plugin_app_id.eq(producer.app_id()),
                row::kind.eq(&signal.kind),
                row::subject_type.eq(subject_type(signal.subject.kind)),
                row::subject_id.eq(&signal.subject.id),
                row::member_id.eq(&signal.subject.member_id),
                row::channel_id.eq(&signal.channel_id),
                row::related.eq(related),
                row::confidence.eq(signal.confidence),
                row::fallback.eq(signal.fallback),
                row::evidence.eq(&signal.evidence),
                row::content.eq(signal.content.as_ref().filter(|_| keeps_content)),
                row::observed_at.eq(valid.observed_at),
                row::expires_at.eq(valid.expires_at),
                row::idempotency_key.eq(&signal.idempotency_key),
                row::plugin_kind_version.eq(signal.kind_version),
                row::facts.eq(facts),
                row::created_at.eq(context.now),
                row::size.eq(size),
                row::content_size.eq(content_size),
            ))
            .execute(work.connection)
            .await?;
        work.used_bytes += i64::from(size);

        let mut missing = signal.gaps.clone();
        if keeps_content {
            done.signals.push(SignalResult::Stored(id));
        } else {
            missing.push((
                "evidence_content".to_owned(),
                DetectionGapReason::StorageFull,
            ));
            done.signals.push(SignalResult::StoredWithoutContent(id));
        }
        for (input, reason) in missing {
            let gap = ReportedGap {
                input,
                reason,
                subject: signal.subject.clone(),
                observed_at: valid.observed_at,
                producer: name.clone(),
            };
            insert_gap(work, &gap, Some(id)).await?;
            gaps.push(gap);
        }
        stored.push((signal, producer.source()));
    }
    Ok((stored, gaps))
}

async fn store_gaps(
    work: &mut Work<'_>,
    producer: &Producer,
    gaps: &[NewGap],
    done: &mut Submission,
) -> QueryResult<Vec<ReportedGap>> {
    let context = work.context;
    let mut stored = Vec::new();
    for gap in gaps {
        let mut subject = gap.subject.clone();
        let is_elsewhere = subject.kind == SubjectKind::Server && subject.id != context.guild_id;
        let is_named = (1..=64).contains(&gap.input.len())
            && gap
                .input
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.'));
        if is_elsewhere || !is_named || !is_id(&subject.id) {
            done.rejected_gaps += 1;
            continue;
        }
        if work.used_bytes + i64::from(GAP_BYTES) > context.limit(Limit::DetectionStorageBytes) {
            done.is_storage_full = true;
            continue;
        }
        if subject.kind == SubjectKind::Member {
            subject.member_id = Some(subject.id.clone());
        }
        let gap = ReportedGap {
            input: gap.input.clone(),
            reason: gap.reason,
            subject,
            observed_at: gap.observed_at.unwrap_or(context.now),
            producer: producer.name(),
        };
        insert_gap(work, &gap, None).await?;
        stored.push(gap);
    }
    Ok(stored)
}

async fn insert_gap(
    work: &mut Work<'_>,
    gap: &ReportedGap,
    signal_id: Option<i32>,
) -> QueryResult<()> {
    use detection_gap as row;

    let guild_id = &work.context.guild_id;
    let id = next_id(work.connection, guild_id, CountedTable::DetectionGap).await?;
    diesel::insert_into(row::table)
        .values((
            row::guild_id.eq(guild_id),
            row::id.eq(id),
            row::signal_id.eq(signal_id),
            row::producer.eq(&gap.producer),
            row::subject_type.eq(subject_type(gap.subject.kind)),
            row::subject_id.eq(&gap.subject.id),
            row::member_id.eq(&gap.subject.member_id),
            row::input.eq(&gap.input),
            row::reason.eq(gap.reason),
            row::observed_at.eq(gap.observed_at),
            row::created_at.eq(work.context.now),
            row::size.eq(GAP_BYTES),
        ))
        .execute(work.connection)
        .await?;
    work.used_bytes += i64::from(GAP_BYTES);
    Ok(())
}

/// Lets a confirmed case's proposals run. Nobody confirms what they haven't been shown, so then
/// only deletions do.
async fn confirm_actions(
    work: &mut Work<'_>,
    case_id: i32,
    moderator: &Actor,
    signals: &[(StoredSignal, i32)],
    only_deletes: bool,
) -> QueryResult<Value> {
    use detection_action as action;

    let is_withheld = signals
        .iter()
        .any(|(signal, _)| is_withheld(&signal.evidence));
    if is_withheld || only_deletes {
        let code = if is_withheld {
            "withheld_content"
        } else {
            "not_all_shown"
        };
        diesel::update(action::table)
            .filter(action::guild_id.eq(&work.context.guild_id))
            .filter(action::case_id.eq(case_id))
            .filter(action::status.eq(DetectionActionStatus::Proposed))
            .filter(action::type_.ne(DetectionActionType::DeleteContent))
            .set((
                action::status.eq(DetectionActionStatus::Cancelled),
                action::error_code.eq(code),
            ))
            .execute(work.connection)
            .await?;
    }
    let counted = signals.iter().filter(|(_, weight)| *weight > 0);
    let mut counted: Vec<_> = counted.map(|(signal, _)| signal.id).collect();
    counted.sort_unstable();
    let approved = work.approve(case_id, moderator, &counted).await?;
    let mut data = json!({ "verdict": "confirm", "approved": approved });
    if is_withheld {
        data["withheld_content"] = true.into();
    }
    if only_deletes {
        data["not_all_shown"] = true.into();
    }
    Ok(data)
}

/// Drops what a dismissed case hasn't done yet, and has the punishments it gave undone.
async fn dismiss_actions(
    work: &mut Work<'_>,
    case_id: i32,
    moderator: &Actor,
) -> QueryResult<Value> {
    use detection_action as action;

    let waiting = [
        DetectionActionStatus::Proposed,
        DetectionActionStatus::Pending,
    ];
    let cancelled = work.cancel(case_id, &waiting).await?;
    let guild_id = &work.context.guild_id;
    let done: Vec<(i32, Value)> = action::table
        .filter(action::guild_id.eq(guild_id))
        .filter(action::case_id.eq(case_id))
        .filter(action::status.eq(DetectionActionStatus::Succeeded))
        .filter(action::undo_status.is_null())
        .filter(action::type_.eq(DetectionActionType::Infraction))
        .select((action::id, action::params))
        .load(work.connection)
        .await?;
    let undoing: Vec<_> = done
        .into_iter()
        .filter(|(_, params)| {
            let punishment = params["action"].as_str();
            punishment.is_some_and(|name| ["Warn", "Mute", "Ban"].contains(&name))
        })
        .map(|(id, _)| id)
        .collect();
    diesel::update(action::table)
        .filter(action::guild_id.eq(guild_id))
        .filter(action::id.eq_any(&undoing))
        .set((
            action::undo_status.eq(DetectionUndoStatus::Pending),
            action::undo_requested_by.eq(&moderator.id),
        ))
        .execute(work.connection)
        .await?;
    Ok(json!({ "verdict": "dismiss", "cancelled": cancelled, "undoing": undoing }))
}

// What plugin apps with a webhook hear about the cases their signals are in.

/// The most of an app's own keys in one notice.
const MAX_NOTICE_KEYS: usize = 50;
/// The most notices a server may have waiting.
const MAX_WAITING_NOTICES: i64 = 1_000;

/// An entry of a case's history that apps may hear about.
pub struct HeardChange {
    case_id: i32,
    event_id: i32,
    kind: DetectionCaseEventType,
    /// The signal that joined, or the case it moved to.
    other: Option<i32>,
}

impl HeardChange {
    pub fn of(
        case_id: i32,
        event_id: i32,
        kind: DetectionCaseEventType,
        data: &Value,
    ) -> Option<Self> {
        use DetectionCaseEventType::{Moved, Opened, SignalAttached, StatusChanged};
        let other = match kind {
            SignalAttached => &data["signal_id"],
            Moved => &data["to_case"],
            Opened | StatusChanged => &Value::Null,
            _ => return None,
        };
        Some(Self {
            case_id,
            event_id,
            kind,
            other: other.as_i64().map(|id| id as i32),
        })
    }
}

/// How plugin apps know a case's state.
pub fn plugin_status(
    status: DetectionCaseStatus,
    reason: Option<DetectionCloseReason>,
) -> &'static str {
    match status {
        DetectionCaseStatus::Open => "open",
        DetectionCaseStatus::Confirmed => "confirmed",
        DetectionCaseStatus::Dismissed => "dismissed",
        DetectionCaseStatus::Expired => "expired",
        DetectionCaseStatus::AutoResolved if reason == Some(DetectionCloseReason::Routed) => {
            "moved"
        }
        DetectionCaseStatus::AutoResolved => "closed_by_flow",
    }
}

/// Writes what apps should hear, and returns how many old notices were dropped for it.
pub async fn write_notices(
    connection: &mut AsyncPgConnection,
    context: &Context,
    changes: &[HeardChange],
) -> QueryResult<usize> {
    use detection_case_signal as link;
    use detection_signal as signal;

    if changes.is_empty() {
        return Ok(0);
    }
    let guild_id = &context.guild_id;
    let apps: Vec<String> = plugin_webhook::table
        .filter(plugin_webhook::guild_id.eq(guild_id))
        .select(plugin_webhook::app_id)
        .load(connection)
        .await?;
    if apps.is_empty() {
        return Ok(0);
    }
    let mut case_ids: Vec<i32> = Vec::new();
    for change in changes {
        if !case_ids.contains(&change.case_id) {
            case_ids.push(change.case_id);
        }
    }
    let links: Vec<(i32, i32, Option<String>, Option<String>)> = link::table
        .inner_join(
            signal::table.on(signal::guild_id
                .eq(link::guild_id)
                .and(signal::id.eq(link::signal_id))),
        )
        .filter(link::guild_id.eq(guild_id))
        .filter(link::case_id.eq_any(&case_ids))
        .filter(signal::plugin_app_id.eq_any(&apps))
        .order(signal::id)
        .select((
            link::case_id,
            signal::id,
            signal::plugin_app_id,
            signal::idempotency_key,
        ))
        .load(connection)
        .await?;
    if links.is_empty() {
        return Ok(0);
    }
    let cases: Vec<Case> = detection_case::table
        .filter(detection_case::guild_id.eq(guild_id))
        .filter(detection_case::id.eq_any(&case_ids))
        .select(Case::as_select())
        .load(connection)
        .await?;
    let cases: HashMap<_, _> = cases.iter().map(|case| (case.id, case)).collect();
    let moves = || {
        let moves = changes
            .iter()
            .filter(|change| change.kind == DetectionCaseEventType::Moved);
        moves.filter_map(|change| Some((change, change.other?)))
    };
    let has = |case_id: i32, app: &String| {
        links
            .iter()
            .any(|(id, _, sender, _)| *id == case_id && sender.as_ref() == Some(app))
    };

    let mut notices = Vec::new();
    for case in case_ids.iter().filter_map(|id| cases.get(id)) {
        let mine = || changes.iter().filter(|change| change.case_id == case.id);
        let closed = mine()
            .filter(|change| change.kind == DetectionCaseEventType::StatusChanged)
            .last();
        let moved = moves().find(|(change, _)| change.case_id == case.id);
        let from = moves().filter(|(_, to)| *to == case.id).last();
        let status = plugin_status(case.status, case.close_reason);
        for app in &apps {
            let theirs: Vec<_> = links
                .iter()
                .filter(|(id, _, sender, _)| *id == case.id && sender.as_ref() == Some(app))
                .collect();
            if theirs.is_empty() {
                continue;
            }
            let has_just_joined = theirs.iter().all(|(_, id, ..)| {
                mine().any(|change| {
                    change.kind == DetectionCaseEventType::SignalAttached
                        && change.other == Some(*id)
                })
            });
            // The case it came from tells of a move.
            let arrived = from.is_some_and(|(change, _)| has(change.case_id, app));
            let (change, event) = if let Some((change, _)) = moved {
                (change, "moved")
            } else if let Some(change) = closed.filter(|_| status != "open") {
                (change, status)
            } else if has_just_joined && !arrived {
                let first = mine().find(|change| change.kind != DetectionCaseEventType::Moved);
                match first {
                    Some(change) => (change, "opened"),
                    None => continue,
                }
            } else {
                continue;
            };
            let keys: Vec<_> = theirs.iter().filter_map(|(.., key)| key.as_ref()).collect();
            let mut payload = json!({
                "id": change.event_id,
                "event": event,
                "case": case.id,
                "member": case.member_id,
                "status": status,
                "at": iso(context.now),
                "keys": keys[..keys.len().min(MAX_NOTICE_KEYS)],
            });
            if keys.len() > MAX_NOTICE_KEYS {
                payload["more"] = true.into();
            }
            if let Some((_, to)) = moved {
                payload["to"] = to.into();
            }
            notices.push((
                plugin_notice::guild_id.eq(guild_id),
                plugin_notice::id.eq(change.event_id),
                plugin_notice::app_id.eq(app),
                plugin_notice::payload.eq(payload),
                plugin_notice::attempts.eq(0),
                plugin_notice::next_at.eq(context.now),
                plugin_notice::created_at.eq(context.now),
            ));
        }
    }
    if notices.is_empty() {
        return Ok(0);
    }
    diesel::insert_into(plugin_notice::table)
        .values(notices)
        .on_conflict_do_nothing()
        .execute(connection)
        .await?;

    let over: Vec<(String, i32)> = plugin_notice::table
        .filter(plugin_notice::guild_id.eq(guild_id))
        .order((plugin_notice::created_at.desc(), plugin_notice::id.desc()))
        .offset(MAX_WAITING_NOTICES)
        .select((plugin_notice::app_id, plugin_notice::id))
        .load(connection)
        .await?;
    for (app_id, id) in &over {
        diesel::delete(plugin_notice::table.find((guild_id, app_id, id)))
            .execute(connection)
            .await?;
    }
    Ok(over.len())
}
