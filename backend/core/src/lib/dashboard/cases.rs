//! The moderation pages: the queue and history of cases, member reports and ban requests, and what
//! moderators do with them.

use std::collections::{BTreeSet, HashMap, HashSet};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, OptionalExtension, QueryDsl,
    QueryableByName, SelectableHelper,
    dsl::sql,
    pg::Pg,
    query_builder::BoxedSqlQuery,
    sql_query,
    sql_types::{BigInt, Bool, Integer, Nullable, Text, Timestamptz},
};
use diesel_async::RunQueryDsl;
use jiff::Timestamp;
use repaint_config::{
    detection::{AltPattern, MODERATOR_FLAG, RiskCheck, find_alt_pattern_problem},
    plugins::Kind as PluginKind,
    tiers::Limit,
};
use repaint_database::tables::{
    BanRequestStatus, DetectionActionStatus, DetectionActionType, DetectionActorType,
    DetectionCaseEventType, DetectionCaseStatus, DetectionCaseStatusType, DetectionCloseReason,
    DetectionGapReason, DetectionSubjectType, DetectionUndoStatus, InfractionAction,
    MessageDeletionSource, MessageReportStatus, SignalSource, SignalSourceType, ban_request,
    detection_alert, detection_case, detection_case_signal, detection_signal, message_report,
    plugin_kind_version,
};
use repaint_text::{length, trim};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    Answered, Context, Lookups, NAME_TIME, Refusal, ensure, read, read_record,
    settings::milliseconds, told,
};
use crate::lib::{
    audit_log::{Action, Actor, Event, Reference},
    ban_requests::{self, BanRequest},
    cache::Member,
    detection::{
        AccountLink, Blocker, Case, CaseDetail, CaseEvent, CaseReply, CaseStep, Confirmation,
        DELETED_OUTSIDE, FlagResult, MoveRefusal, MoveResult, RemovedLinks, StoredSignal, Surface,
        action_name, action_state, confirm_blocker, content_since, describe_code, describe_gap,
        describe_state, is_reversible, is_shown, status_text, test_alt_pattern,
    },
    handling::Failure,
    infractions::dashboard_permission,
    reports::{self, MessageReport, Part},
    utils::{ChannelId, GuildId, MessageId, UserId},
};

const PAGE_SIZE: i64 = 25;

/// The most of a case's signals and history that its page lists.
const MAX_LISTED_SIGNALS: usize = 100;
const MAX_LISTED_ENTRIES: usize = 200;

const MAX_LISTED_REPORTERS: usize = 10;

const PUNISHMENTS: [InfractionAction; 4] = [
    InfractionAction::Warn,
    InfractionAction::Mute,
    InfractionAction::Kick,
    InfractionAction::Ban,
];

const ONLY_A_BAN: &str = "They've left the server, so only a ban can reach them.";

fn message_url(guild_id: GuildId, channel_id: &str, id: &str) -> String {
    format!("https://discord.com/channels/{guild_id}/{channel_id}/{id}")
}

fn done(is_done: bool, message: impl Into<String>) -> Value {
    json!({ "done": is_done, "message": message.into() })
}

impl From<CaseReply> for Value {
    fn from(reply: CaseReply) -> Self {
        done(reply.is_done, reply.text)
    }
}

/// Reads what a moderator typed in a field, if anything.
fn typed(text: Option<String>, most: usize, name: &str) -> Result<Option<String>, Refusal> {
    let text = text.unwrap_or_default();
    ensure(length(&text) <= most, name)?;
    let text = trim(&text);
    Ok((!text.is_empty()).then(|| text.to_owned()))
}

/// A punishment with its reason and duration.
type Chosen = (InfractionAction, Option<String>, Option<String>);

fn read_punishment(input: &Value) -> Result<Chosen, Refusal> {
    #[derive(Deserialize)]
    struct Input {
        action: String,
        reason: Option<String>,
        duration: Option<String>,
    }
    let Input {
        action,
        reason,
        duration,
    } = read(input)?;
    let mut known = PUNISHMENTS.into_iter();
    let Some(action) = known.find(|known| known.name() == action) else {
        return Err(Refusal::BadRequest("action: Invalid input".to_owned()));
    };

    let reason = typed(reason, 1_024, "reason")?;

    Ok((action, reason, typed(duration, 32, "duration")?))
}

// The queue and the history.

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum View {
    Queue,
    History,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum RecordKind {
    Case,
    Report,
    BanRequest,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Sort {
    Score,
    Oldest,
    Newest,
}

/// Which records a page lists.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Search {
    view: View,
    show: Option<RecordKind>,
    flow_id: Option<String>,
    source: Option<String>,
    status: Option<String>,
    member_id: Option<UserId>,
    opened_from: Option<i64>,
    opened_before: Option<i64>,
    sort: Sort,
    page: i64,
}

impl Search {
    /// Searches for anything.
    pub(super) fn new(view: View, sort: Sort, page: i64) -> Self {
        Self {
            view,
            show: None,
            flow_id: None,
            source: None,
            status: None,
            member_id: None,
            opened_from: None,
            opened_before: None,
            sort,
            page,
        }
    }

    pub(super) fn about(self, member_id: UserId) -> Self {
        Self {
            member_id: Some(member_id),
            ..self
        }
    }
}

/// Gets how many pages there are, which is at least one.
pub(super) fn last_page(total: i64, size: i64) -> i64 {
    (total.max(1) + size - 1) / size
}

pub(super) fn read_time(time: Option<i64>, name: &str) -> Result<Option<Timestamp>, Refusal> {
    let Some(time) = time else { return Ok(None) };
    ensure((0..=8_000_000_000_000).contains(&time), name)?;
    Ok(Timestamp::from_millisecond(time).ok())
}

/// Everything that matches a search. Whatever isn't asked for is null.
const WAITING: &str = r#"WITH waiting AS (
    SELECT 'case' AS kind, id, score, opened_at, escalated_at IS NOT NULL AS escalated
    FROM "DetectionCase" found
    WHERE guild_id = $1 AND $2 AND ($3 IS NULL OR status = $3)
        AND ($4 IS NULL OR member_id = $4)
        AND ($5 IS NULL OR opened_at >= $5) AND ($6 IS NULL OR opened_at < $6)
        AND ($7 IS NULL OR flow_id = $7)
        AND ($8 IS NULL OR EXISTS (
            SELECT 1 FROM "DetectionCaseSignal" link
            JOIN "DetectionSignal" signal
                ON signal.guild_id = link.guild_id AND signal.id = link.signal_id
            WHERE link.guild_id = found.guild_id AND link.case_id = found.id
                AND signal.source = $8))
    UNION ALL
    SELECT 'report', id, NULL::integer, reported_at, false FROM "MessageReport"
    WHERE guild_id = $1 AND $9 AND status = 'Pending' AND ($4 IS NULL OR author_id = $4)
        AND ($5 IS NULL OR reported_at >= $5) AND ($6 IS NULL OR reported_at < $6)
    UNION ALL
    SELECT 'ban_request', id, NULL::integer, requested_at, false FROM "BanRequest"
    WHERE guild_id = $1 AND $10 AND status = 'Pending' AND ($4 IS NULL OR target_id = $4)
        AND ($5 IS NULL OR requested_at >= $5) AND ($6 IS NULL OR requested_at < $6)
)"#;

#[derive(QueryableByName)]
struct Counted {
    #[diesel(sql_type = BigInt)]
    count: i64,
}

#[derive(QueryableByName)]
struct Listed {
    #[diesel(sql_type = Text)]
    kind: String,
    #[diesel(sql_type = Integer)]
    id: i32,
}

/// Reads a value of one of the database's enums.
pub(super) fn known<Known: Copy>(
    all: &[Known],
    name: fn(Known) -> &'static str,
    text: &Option<String>,
    field: &str,
) -> Result<Option<Known>, Refusal> {
    let Some(text) = text else { return Ok(None) };
    let found = all.iter().copied().find(|known| name(*known) == text);
    ensure(found.is_some(), field)?;
    Ok(found)
}

/// A search whose input was checked.
struct Sought {
    guild_id: String,
    search: Search,
    status: Option<DetectionCaseStatus>,
    source: Option<SignalSource>,
    from: Option<Timestamp>,
    before: Option<Timestamp>,
}

impl Sought {
    fn read(guild_id: GuildId, search: Search) -> Result<Self, Refusal> {
        ensure((1..=100_000).contains(&search.page), "page")?;
        let flow = search.flow_id.as_deref();
        let is_fine = flow.is_none_or(|id| (1..=64).contains(&length(id)));
        ensure(is_fine, "flowId")?;
        let statuses = DetectionCaseStatus::ALL;
        let status = known(
            statuses,
            DetectionCaseStatus::name,
            &search.status,
            "status",
        )?;

        Ok(Self {
            guild_id: guild_id.to_string(),
            status: match search.view {
                View::Queue => Some(DetectionCaseStatus::Open),
                View::History => status,
            },
            source: known(
                SignalSource::ALL,
                SignalSource::name,
                &search.source,
                "source",
            )?,
            from: read_time(search.opened_from, "openedFrom")?,
            before: read_time(search.opened_before, "openedBefore")?,
            search,
        })
    }

    /// Asks something about everything that matches.
    fn ask(&self, question: &str) -> BoxedSqlQuery<'static, Pg, diesel::query_builder::SqlQuery> {
        let Search {
            view,
            show,
            flow_id,
            member_id,
            ..
        } = &self.search;

        let is_queue = *view == View::Queue;

        // The history only has cases.
        let wants = |kind| match show {
            Some(shown) if is_queue => *shown == kind,
            _ => is_queue || kind == RecordKind::Case,
        };
        let is_any_flow = flow_id.is_none();
        let may_be_report = self
            .source
            .is_none_or(|source| source == SignalSource::Report);
        let wants_reports = wants(RecordKind::Report) && is_any_flow && may_be_report;
        let wants_requests = wants(RecordKind::BanRequest) && is_any_flow && self.source.is_none();

        sql_query(format!("{WAITING} {question}"))
            .into_boxed()
            .bind::<Text, _>(self.guild_id.clone())
            .bind::<Bool, _>(wants(RecordKind::Case))
            .bind::<Nullable<DetectionCaseStatusType>, _>(self.status)
            .bind::<Nullable<Text>, _>(member_id.map(|id| id.to_string()))
            .bind::<Nullable<Timestamptz>, _>(self.from)
            .bind::<Nullable<Timestamptz>, _>(self.before)
            .bind::<Nullable<Text>, _>(flow_id.clone())
            .bind::<Nullable<SignalSourceType>, _>(self.source)
            .bind::<Bool, _>(wants_reports)
            .bind::<Bool, _>(wants_requests)
    }

    fn order(&self) -> String {
        let direction = match self.search.sort {
            Sort::Newest => "DESC",
            _ => "ASC",
        };

        // Escalated cases come first in the queue, whatever its order.
        let escalated = match self.search.view {
            View::Queue => "escalated DESC,",
            View::History => "",
        };
        let score = match self.search.sort {
            Sort::Score => "score DESC NULLS LAST,",
            _ => "",
        };

        format!("{escalated} {score} opened_at {direction}, kind {direction}, id {direction}")
    }
}

/// Where a case's signals came from: the kind of source, and the app for a plugin's.
pub(super) type Mark = (SignalSource, Option<String>);

fn sort_marks(marks: &mut Vec<Mark>) {
    marks.sort_by_cached_key(|(source, app)| {
        let place = match source {
            SignalSource::Content => 0,
            SignalSource::Risk => 1,
            SignalSource::Plugin => 2,
            SignalSource::Report => 3,
        };
        (place, app.clone())
    });
    marks.dedup();
}

pub(super) fn describe_mark((source, app): &Mark) -> Value {
    json!({ "source": source.name(), "app": app })
}

fn describe_summary(lookups: &Lookups, case: &Case, marks: &[Mark]) -> Value {
    let is_channel = case.subject_type == DetectionSubjectType::Channel;
    json!({
        "id": case.id,
        "flowName": case.flow_name,
        "status": case.status.name(),
        "score": case.score,
        "band": case.band,
        "sources": marks.iter().map(describe_mark).collect::<Value>(),
        "subject": {
            "type": case.subject_type.name(),
            "id": case.subject_id,
            "member": lookups.someone(case.member_id.as_deref()),
            "channel": is_channel.then(|| lookups.channel(&case.subject_id)),
        },
        "openedAt": case.opened_at.as_millisecond(),
        "updatedAt": case.updated_at.as_millisecond(),
        "closedAt": milliseconds(case.closed_at),
        "isEscalated": case.escalated_at.is_some(),
    })
}

/// Something a page lists.
pub(super) enum Entry {
    Case(Box<Case>, Vec<Mark>),
    Report(Box<MessageReport>),
    BanRequest(BanRequest),
}

impl Entry {
    /// Gets everyone it names.
    pub(super) fn people(&self) -> Vec<String> {
        match self {
            Self::Case(case, _) => case.member_id.iter().cloned().collect(),
            Self::Report(report) => vec![report.author_id.to_string()],
            Self::BanRequest(request) => [request.target_id, request.requested_by]
                .map(|id| id.to_string())
                .to_vec(),
        }
    }

    pub(super) fn describe(&self, lookups: &Lookups) -> Value {
        match self {
            Self::Case(case, marks) => {
                let mut item = describe_summary(lookups, case, marks);
                item["kind"] = "case".into();
                item
            }
            Self::Report(report) => {
                let others = report.additional_reporters.as_ref();
                json!({
                    "kind": "report",
                    "id": report.id,
                    "member": lookups.person(report.author_id),
                    "channel": lookups.channel(report.channel_id),
                    "reporters": 1 + others.map_or(0, Vec::len),
                    "isMessageDeleted": report.message_deleted,
                    "openedAt": report.reported_at.as_millisecond(),
                })
            }
            Self::BanRequest(request) => json!({
                "kind": "ban_request",
                "id": request.id,
                "member": lookups.person(request.target_id),
                "requestedBy": lookups.person(request.requested_by),
                "openedAt": request.requested_at.as_millisecond(),
            }),
        }
    }
}

/// A page of what a search finds.
pub(super) struct Listing {
    pub entries: Vec<Entry>,
    pub total: i64,
    pub page: i64,
}

impl Context {
    pub(super) async fn list(&self, search: Search) -> Result<Listing, Refusal> {
        let sought = Sought::read(self.guild.id, search)?;
        let guild_id = &sought.guild_id;

        let mut connection = self.app.database.get().await?;

        let counted = sought.ask("SELECT count(*) AS count FROM waiting");
        let Counted { count: total } = counted.get_result(&mut connection).await?;
        let page = last_page(total, PAGE_SIZE).min(sought.search.page);
        let order = sought.order();
        let skipped = (page - 1) * PAGE_SIZE;
        let listed: Vec<Listed> = sought
            .ask(&format!(
                "SELECT kind, id FROM waiting ORDER BY {order} LIMIT {PAGE_SIZE} OFFSET {skipped}"
            ))
            .load(&mut connection)
            .await?;

        let ids_of = |kind: &str| -> Vec<i32> {
            let own = listed.iter().filter(|listed| listed.kind == kind);
            own.map(|listed| listed.id).collect()
        };

        let case_ids = ids_of("case");
        let cases: Vec<Case> = detection_case::table
            .filter(detection_case::guild_id.eq(guild_id))
            .filter(detection_case::id.eq_any(&case_ids))
            .select(Case::as_select())
            .load(&mut connection)
            .await?;

        let on_link = detection_signal::guild_id
            .eq(detection_case_signal::guild_id)
            .and(detection_signal::id.eq(detection_case_signal::signal_id));
        let sources: Vec<(i32, SignalSource, Option<String>)> = detection_case_signal::table
            .inner_join(detection_signal::table.on(on_link))
            .filter(detection_case_signal::guild_id.eq(guild_id))
            .filter(detection_case_signal::case_id.eq_any(&case_ids))
            .select((
                detection_case_signal::case_id,
                detection_signal::source,
                detection_signal::plugin_app_id,
            ))
            .distinct()
            .load(&mut connection)
            .await?;

        let mut marks: HashMap<i32, Vec<Mark>> = HashMap::new();
        for (case_id, source, app) in sources {
            marks.entry(case_id).or_default().push((source, app));
        }

        marks.values_mut().for_each(sort_marks);
        let mut found: HashMap<(&str, i32), Entry> = HashMap::new();
        for case in cases {
            let (id, marks) = (case.id, marks.remove(&case.id).unwrap_or_default());
            found.insert(("case", id), Entry::Case(Box::new(case), marks));
        }

        let reports: Vec<MessageReport> = message_report::table
            .filter(message_report::guild_id.eq(guild_id))
            .filter(message_report::id.eq_any(ids_of("report")))
            .load(&mut connection)
            .await?;
        for report in reports {
            found.insert(("report", report.id), Entry::Report(Box::new(report)));
        }

        let requests: Vec<BanRequest> = ban_request::table
            .filter(ban_request::guild_id.eq(guild_id))
            .filter(ban_request::id.eq_any(ids_of("ban_request")))
            .load(&mut connection)
            .await?;
        for request in requests {
            found.insert(("ban_request", request.id), Entry::BanRequest(request));
        }

        let entries = listed
            .iter()
            .filter_map(|listed| found.remove(&(listed.kind.as_str(), listed.id)));

        Ok(Listing {
            entries: entries.collect(),
            total,
            page,
        })
    }

    /// Lists what waits for review, or cases of the past.
    pub(super) async fn cases(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            query: Search,
        }
        let Listing {
            entries,
            total,
            page,
        } = self.list(read::<Input>(input)?.query).await?;

        let mut connection = self.app.database.get().await?;
        let mut flows: Vec<(String, String)> = detection_case::table
            .filter(detection_case::guild_id.eq(self.guild.id.to_string()))
            .distinct_on(detection_case::flow_id)
            .order((detection_case::flow_id, detection_case::opened_at.desc()))
            .select((detection_case::flow_id, detection_case::flow_name))
            .load(&mut connection)
            .await?;

        flows.sort_by_cached_key(|(_, name)| name.to_lowercase());
        drop(connection);

        let viewer = self.viewer().await?;
        let people = entries.iter().flat_map(Entry::people);
        let lookups = self.lookups(viewer, people, [], NAME_TIME).await;
        let flow = |(id, name): &(String, String)| json!({ "id": id, "name": name });

        Ok(json!({
            "items": entries.iter().map(|entry| entry.describe(&lookups)).collect::<Value>(),
            "total": total,
            "page": page,
            "pageSize": PAGE_SIZE,
            "flows": flows.iter().map(flow).collect::<Value>(),
            "queue": self.queue_fill().await?,
            "flagFlows": match self.settings.data.detection.enabled {
                true => self.running_flows(|_| true),
                false => json!([]),
            },
        }))
    }

    /// Lists the flows that run.
    fn running_flows(&self, is_listed: impl Fn(&repaint_config::detection::Flow) -> bool) -> Value {
        let limit = self.settings.limit(Limit::DetectionFlows) as usize;
        let flows = self
            .settings
            .data
            .detection
            .running_flows(limit)
            .filter(|flow| is_listed(flow));

        flows
            .map(|flow| json!({ "id": flow.id, "name": flow.name }))
            .collect()
    }

    /// Counts what waits, and how much may.
    pub(super) async fn queue_fill(&self) -> Result<Value, Failure> {
        let settings = &self.settings;
        let guild_id = self.guild.id.to_string();
        let cases = self.app.count_open_cases(settings).await?;

        let mut connection = self.app.database.get().await?;
        let reports: i64 = message_report::table
            .filter(message_report::guild_id.eq(&guild_id))
            .filter(message_report::status.eq(MessageReportStatus::Pending))
            .count()
            .get_result(&mut connection)
            .await?;

        let requests: i64 = ban_request::table
            .filter(ban_request::guild_id.eq(&guild_id))
            .filter(ban_request::status.eq(BanRequestStatus::Pending))
            .count()
            .get_result(&mut connection)
            .await?;

        let fill = |open: i64, limit| json!({ "open": open, "limit": settings.limit(limit) });

        Ok(json!({
            "cases": fill(cases, Limit::OpenCases),
            "reports": fill(reports, Limit::OpenMessageReports),
            "banRequests": fill(requests, Limit::PendingBanRequests),
        }))
    }
}

// A case's page.

fn close_reason(reason: DetectionCloseReason) -> &'static str {
    use DetectionCloseReason::{
        AgeLimit, ClosedByStep, FlowPolicy, OverflowClosed, OverflowExpired, Reviewed, Routed,
    };
    match reason {
        Reviewed => "A moderator reviewed it",
        FlowPolicy => "Its flow acts at this level without review",
        OverflowClosed => "The queue was full, and its flow closes new cases then",
        OverflowExpired => {
            "The queue was full, and its flow makes room by expiring the oldest case"
        }
        AgeLimit => "It passed the age limit for cases",
        ClosedByStep => "A step of its flow closed it, doing nothing to the member",
        Routed => "It moved to another flow",
    }
}

fn move_refusal(why: &str) -> Option<&'static str> {
    Some(match why {
        "off" => "that flow is off or past the plan's limit",
        "differs" => "that flow gathers cases differently",
        "already_used" => "that flow already used its signals",
        "not_taken" => "that flow's rules didn't open a case",
        "queue_full" => "that flow's queue is full",
        _ => return None,
    })
}

/// Says what of a signal is shown to nobody.
fn describe_withheld(evidence: &Value) -> Vec<&'static str> {
    let is_linked = evidence["linked"] == true;
    let images = evidence.get("images").filter(|_| !is_linked);
    let mut said = Vec::new();
    if let Some(withheld) = evidence.get("withheld") {
        said.push(match withheld.as_str() {
            Some("sexual_minors") => {
                "Its text is shown to nobody: flagged as sexual content involving minors."
            }
            Some("unchecked") => "Its text is shown to nobody: it couldn't be screened.",
            _ => "Its text is shown to nobody.",
        });
    }

    match images.map(|images| images.as_str().unwrap_or_default()) {
        None | Some("cleared") => {}
        Some("sexual") => said.push("Its images are shown to nobody: flagged as sexual."),
        Some("unchecked") => {
            said.push("Its images aren't shown: not all of them could be checked.");
        }
        // Images follow their message's text, whose own sentence says why.
        Some(_) => said.push("Its images are shown to nobody."),
    }

    said
}

/// Writes out the words for a list of keys.
fn named(keys: &Value, name: fn(&str) -> Option<&'static str>) -> Vec<&'static str> {
    let keys = keys.as_array().into_iter().flatten();
    keys.filter_map(|key| name(key.as_str()?)).collect()
}

/// Says why a message was likelier to be scanned.
fn describe_read_for(evidence: &Value) -> Option<String> {
    let said = named(&evidence["read_for"], |reason| {
        Some(match reason {
            "priority_member" => "its author had cases confirmed lately",
            "moderator_mention" => "it called a reviewer",
            "shouting" => "its channel was shouting",
            "copied" => "another member had just posted nearly the same",
            "burst" => "its channel had a burst of messages",
            "pile_on" => "replies were piling onto one message",
            "quick_edit" => "a message there had just been edited",
            "peak" => "its channel was peaking",
            _ => return None,
        })
    });

    let said = said.join(", and ");
    (!said.is_empty()).then(|| format!("Likelier to be scanned because {said}."))
}

pub(super) fn surface_name(surface: &str) -> Option<&'static str> {
    Some(match surface {
        "username" => "username",
        "display_name" => "display name",
        "nickname" => "nickname",
        "avatar" => "avatar",
        "server_avatar" => "server avatar",
        "avatar_decoration" => "avatar decoration",
        "banner" => "banner",
        "server_banner" => "server banner",
        "server_tag" => "server tag",
        "custom_status" => "custom status",
        _ => return None,
    })
}

/// Says which parts of a member's profile a finding was read from.
fn describe_profile(evidence: &Value) -> Option<String> {
    let said = named(&evidence["account_surfaces"], surface_name).join(", ");
    (!said.is_empty()).then(|| format!("Read from their {said}."))
}

/// Counts what an entry of a case's history lists, or gets the count it holds.
fn count(data: &Value) -> u64 {
    match data.as_array() {
        Some(list) => list.len() as u64,
        None => data.as_u64().unwrap_or_default(),
    }
}

fn quote_flow(name: &Value) -> String {
    match name.as_str().filter(|name| !name.is_empty()) {
        Some(name) => format!("\"{name}\""),
        None => "another flow".to_owned(),
    }
}

fn plural(count: u64, one: &str, more: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { more })
}

fn find_named<Known: Copy>(
    all: &[Known],
    name: fn(Known) -> &'static str,
    text: &Value,
) -> Option<Known> {
    let text = text.as_str()?;
    all.iter().copied().find(|known| name(*known) == text)
}

/// What entries of a case's history are described with.
struct Entries<'e> {
    labels: &'e HashMap<String, String>,
    actions: HashMap<i64, String>,
}

impl Entries<'_> {
    fn describe(&self, event: &CaseEvent) -> String {
        use DetectionCaseEventType as Type;
        let data = &event.data;
        match event.type_ {
            Type::Opened => "Case opened".to_owned(),
            Type::SignalAttached => self.attached(data),
            Type::SignalsExpired => {
                let signals = plural(count(&data["signal_ids"]), "signal", "signals");
                format!("{signals} stopped counting")
            }
            Type::BandRaised => "The score reached a higher alert band".to_owned(),
            Type::CoverageGap => {
                let reasons = DetectionGapReason::ALL;
                let reason = find_named(reasons, DetectionGapReason::name, &data["reason"]);
                let input = data["input"].as_str().unwrap_or_default();
                let gap = describe_gap(input, reason.unwrap_or(DetectionGapReason::Failed));

                // An entry for skipped messages gathers an hour of one channel's.
                match data["count"].as_u64().filter(|count| *count > 1) {
                    Some(count) => format!("Not checked: {gap}, {count} messages"),
                    None => format!("Not checked: {gap}"),
                }
            }
            Type::ActionsDecided => self.decided(data),
            Type::ActionCompleted | Type::ActionUndone => self.result(event),
            Type::StatusChanged => {
                let reasons = DetectionCloseReason::ALL;
                let why = find_named(reasons, DetectionCloseReason::name, &data["reason"]);
                let status = status_text(event.status);
                match why.filter(|why| *why != DetectionCloseReason::Reviewed) {
                    Some(why) => format!("{status}. {}", close_reason(why)),
                    None => status.to_owned(),
                }
            }
            Type::ModeratorAction => describe_moderator(data),
            Type::Escalated => "A step escalated it, so it waits for a moderator".to_owned(),
            Type::Moved => match data["to_flow_name"].as_str() {
                Some(name) if !name.is_empty() => {
                    format!("Moved to {}", quote_flow(&data["to_flow_name"]))
                }
                _ => format!("Moved here from {}", quote_flow(&data["from_flow_name"])),
            },
            Type::MoveRefused => {
                let why = data["why"]
                    .as_str()
                    .and_then(move_refusal)
                    .unwrap_or("it didn't take the case");
                format!(
                    "Couldn't move to {}: {why}",
                    quote_flow(&data["to_flow_name"])
                )
            }
        }
    }

    fn attached(&self, data: &Value) -> String {
        let kind = data["kind"].as_str().filter(|kind| !kind.is_empty());
        let label = kind.map(|kind| self.labels.get(kind).map_or(kind, String::as_str));
        let mut text = format!("{} signal", label.unwrap_or("A"));
        if let Some(confidence) = data["confidence"].as_f64() {
            text += &format!(", {}% confident", (confidence * 100.0).round());
        }

        if data["weight"].is_number() {
            text += &format!(", weight {}", data["weight"]);
        }

        text
    }

    fn decided(&self, data: &Value) -> String {
        let named = |ids: &Value| {
            let ids = ids.as_array().into_iter().flatten();
            let names = ids.filter_map(|entry| {
                let id = entry.as_i64().or_else(|| entry["id"].as_i64())?;
                Some(self.actions.get(&id)?.as_str())
            });
            let names = names.collect::<Vec<_>>().join(", ");
            (!names.is_empty()).then_some(names)
        };

        let mut text = match named(&data["actions"]) {
            Some(decided) => format!("Decided: {decided}"),
            None => "The flow's level was reached".to_owned(),
        };
        if let Some(approved) = named(&data["approved"]) {
            text += &format!("; approved: {approved}");
        }

        match count(&data["cancelled"]) {
            0 => {}
            cancelled => text += &format!("; {cancelled} earlier proposals dropped"),
        }

        text
    }

    fn result(&self, event: &CaseEvent) -> String {
        let data = &event.data;
        let action = data["action_id"].as_i64();
        let name = action
            .and_then(|id| self.actions.get(&id))
            .cloned()
            .or_else(|| Some(data["type"].as_str()?.to_owned()));

        // An undo's entry holds how the undo went, and any other the action's own status.
        let (status, undo) = if event.type_ == DetectionCaseEventType::ActionUndone {
            let all = DetectionUndoStatus::ALL;
            let undo = find_named(all, DetectionUndoStatus::name, &data["status"])
                .unwrap_or(DetectionUndoStatus::Failed);
            (DetectionActionStatus::Succeeded, Some(undo))
        } else {
            let all = DetectionActionStatus::ALL;
            let status = find_named(all, DetectionActionStatus::name, &data["status"]);
            (status.unwrap_or(DetectionActionStatus::Failed), None)
        };

        let state = describe_state(status, undo, data["error_code"].as_str());

        format!("{}: {state}", name.unwrap_or_else(|| "Action".to_owned()))
    }
}

/// Describes what a moderator did with a case, or that its messages were deleted elsewhere.
fn describe_moderator(data: &Value) -> String {
    let deleted = count(&data["message_ids"]);
    let place = if data["through"] == "dashboard" {
        "the dashboard"
    } else {
        "the alert"
    };
    let words = match (data["action"].as_str(), data["punishment"].as_str()) {
        (Some("delete"), _) => {
            format!(
                "Deleted {} from {place}",
                plural(deleted, "message", "messages")
            )
        }
        (Some(DELETED_OUTSIDE), _) => {
            let messages = plural(deleted, "flagged message was", "flagged messages were");
            let sources = MessageDeletionSource::ALL;
            let source = find_named(sources, MessageDeletionSource::name, &data["source"]);
            let by = match source {
                Some(MessageDeletionSource::Author) => " by its author or a bot",
                Some(MessageDeletionSource::Bot) => " by a bot",
                Some(MessageDeletionSource::Ban) => " by a ban",
                _ => "",
            };

            format!("{messages} deleted in Discord{by}")
        }
        (_, Some(punishment)) if !punishment.is_empty() => {
            format!("Punished from {place}: {punishment}")
        }
        _ => format!("Acted from {place}"),
    };

    let mut skipped = Vec::new();
    for (key, text) in [("not_allowed", "not allowed"), ("failed", "failed")] {
        if let Some(count) = data[key].as_u64().filter(|count| *count > 0) {
            skipped.push(format!("{count} {text}"));
        }
    }

    let code = data["error_code"].as_str().filter(|code| !code.is_empty());
    skipped.extend(code.map(|code| describe_code(code).to_owned()));

    if skipped.is_empty() {
        words
    } else {
        format!("{words} ({})", skipped.join(", "))
    }
}

/// Gets the signals a case's page lists, newest first.
fn listed_signals(detail: &CaseDetail) -> impl Iterator<Item = &(StoredSignal, i32)> {
    detail.signals.iter().rev().take(MAX_LISTED_SIGNALS)
}

/// Gets who the signal says a member's name looks like.
fn resembled(signal: &StoredSignal) -> Option<&str> {
    signal.related[0]["id"].as_str()
}

impl Context {
    /// Gets a case, or null when it's gone.
    pub(super) async fn case(&self, id: &str) -> Answered {
        let id = read_record(id, "caseId")?;
        let Some(detail) = self.app.load_case(&self.settings, id).await? else {
            return Ok(Value::Null);
        };

        let CaseDetail {
            case,
            signals,
            events,
            actions,
        } = &detail;

        let guild_id = self.guild.id;
        let listed: Vec<_> = listed_signals(&detail).collect();
        let omitted_events = events.len().saturating_sub(MAX_LISTED_ENTRIES);
        let events = &events[omitted_events..];

        let mut connection = self.app.database.get().await?;
        let alert: Option<(String, String)> = detection_alert::table
            .find((guild_id.to_string(), id))
            .select((detection_alert::channel_id, detection_alert::message_id))
            .first(&mut connection)
            .await
            .optional()?;
        drop(connection);

        let kinds = listed.iter().map(|(signal, _)| signal.kind.as_str()).chain(
            events
                .iter()
                .filter_map(|event| event.data["kind"].as_str()),
        );
        let labels = self.kind_names(kinds.collect()).await?;
        let lines = self
            .plugin_lines(listed.iter().map(|(signal, _)| signal))
            .await?;
        let member = case.member_id.as_deref().and_then(|id| id.parse().ok());
        let links = match member {
            Some(id) => self.app.account_links(guild_id, id).await?,
            None => Vec::new(),
        };

        let flags = || {
            let signals = listed.iter().map(|(signal, _)| signal);
            signals.filter(|signal| signal.kind == MODERATOR_FLAG.kind)
        };
        let banned_name = RiskCheck::BannedName.kind();
        let mut people: Vec<String> = case.member_id.iter().cloned().collect();
        people.extend(case.closed_by_id.clone());
        people.extend(events.iter().filter_map(|event| event.actor_id.clone()));
        people.extend(
            flags().filter_map(|signal| Some(signal.evidence["moderator_id"].as_str()?.to_owned())),
        );
        people.extend(
            links
                .iter()
                .flat_map(|link| [link.first_id.clone(), link.second_id.clone()]),
        );

        for (signal, _) in &listed {
            if signal.kind == banned_name {
                people.extend(resembled(signal).map(str::to_owned));
            }
        }

        let channels: Vec<_> = flags()
            .filter_map(|signal| signal.channel_id.clone())
            .chain(links.iter().map(|link| link.channel_id.clone()))
            .collect();
        let viewer = self.viewer().await?;
        let lookups = self.lookups(viewer, people, channels, NAME_TIME).await;

        let mark = |signal: &StoredSignal| (signal.source, signal.plugin_app_id.clone());
        let describe_actor = |kind: DetectionActorType, id: Option<&str>| {
            let is_moderator = kind == DetectionActorType::Moderator;
            let label = match kind {
                DetectionActorType::Moderator => "A moderator".to_owned(),
                DetectionActorType::Flow => format!("The {} flow", case.flow_name),
                DetectionActorType::Plugin => "A plugin".to_owned(),
                DetectionActorType::System => "Repaint".to_owned(),
            };

            json!({
                "type": kind.name(),
                "person": lookups.someone(id.filter(|_| is_moderator)),
                "label": label,
            })
        };

        // A closed case's score stays as it was, so nothing about it expires any further.
        let counted_until = case.closed_at.unwrap_or_else(Timestamp::now);
        let describe_signal = |(signal, weight): &&(StoredSignal, i32)| {
            let evidence = &signal.evidence;
            let is_message = signal.subject_type == DetectionSubjectType::Message;
            let channel_id = signal.channel_id.as_deref().filter(|_| is_message);
            let message = channel_id.map(|channel_id| {
                json!({
                    "url": message_url(guild_id, channel_id, &signal.subject_id),
                    "channel": lookups.channel(channel_id),
                })
            });

            let mut described = json!({
                "id": signal.id,
                "label": labels.get(&signal.kind).unwrap_or(&signal.kind),
                "mark": describe_mark(&mark(signal)),
                "confidence": signal.confidence,
                "isFallback": signal.fallback,
                "weight": weight,
                "isCounted": signal.expires_at > counted_until,
                "observedAt": signal.observed_at.as_millisecond(),
                "expiresAt": signal.expires_at.as_millisecond(),
                "message": message,
                "withheld": describe_withheld(evidence),
                "hasText": signal.has_content(),
                "hasLinkedFiles": evidence["linked"] == true,
                "readFor": describe_read_for(evidence),
                "profile": describe_profile(evidence),
            });

            if let Some(line) = lines.get(&signal.id) {
                described["line"] = line.line(evidence, None).into();
            }

            if signal.kind == MODERATOR_FLAG.kind
                && let Some(moderator_id) = evidence["moderator_id"].as_str()
            {
                let reason = evidence["reason"].as_str();
                let can_read = || {
                    let channel_id = signal.channel_id.as_ref();
                    channel_id.is_some_and(|id| lookups.can_read(id))
                };

                // It may quote a message that not every moderator can read.
                let is_hidden = reason.is_some() && is_message && !can_read();
                described["flag"] = json!({
                    "by": lookups.person(moderator_id),
                    "reason": reason.filter(|_| !is_hidden),
                    "isReasonHidden": is_hidden,
                });
            }

            if signal.kind == banned_name {
                let id = resembled(signal).filter(|_| lookups.sees_bans);
                described["resembles"] = json!({ "member": lookups.someone(id) });
            }

            described
        };

        let marks: HashMap<i32, Mark> = signals
            .iter()
            .map(|(signal, _)| (signal.id, mark(signal)))
            .collect();
        let entries = Entries {
            labels: &labels,
            actions: actions
                .iter()
                .map(|action| (i64::from(action.id), action_name(action)))
                .collect(),
        };

        let describe_entry = |event: &CaseEvent| {
            let is_attached = event.type_ == DetectionCaseEventType::SignalAttached;
            let attached = is_attached.then_some(&event.data).and_then(|data| {
                let id = data["signal_id"].as_i64().and_then(|id| id.try_into().ok());
                let known = id.and_then(|id: i32| marks.get(&id)).cloned();
                let sources = SignalSource::ALL;
                let source = || find_named(sources, SignalSource::name, &data["source"]);
                known.or_else(|| Some((source()?, None)))
            });

            json!({
                "id": event.id,
                "at": event.created_at.as_millisecond(),
                "text": entries.describe(event),
                "actor": describe_actor(event.actor_type, event.actor_id.as_deref()),
                "score": event.score,
                "mark": attached.as_ref().map(describe_mark),
            })
        };

        let describe_action = |action: &CaseStep| {
            let text = format!("{}: {}", action_name(action), action_state(action));
            json!({ "id": action.id, "text": text })
        };

        let mut sources = marks.values().cloned().collect();
        sort_marks(&mut sources);
        let mut described = describe_summary(&lookups, case, &sources);
        let closed_by = case.closed_by_type;
        let more = json!({
            "closedBy": closed_by.map(|kind| describe_actor(kind, case.closed_by_id.as_deref())),
            "closeReason": case.close_reason.map(close_reason),
            "signals": listed.iter().map(describe_signal).collect::<Value>(),
            "omittedSignals": signals.len() - listed.len(),
            "history": events.iter().map(describe_entry).collect::<Value>(),
            "omittedEntries": omitted_events,
            "actions": actions
                .iter()
                .filter(|action| is_shown(action))
                .map(describe_action)
                .collect::<Value>(),
            "notChecked": detail
                .gaps()
                .iter()
                .map(|(input, reason)| describe_gap(input, *reason))
                .collect::<Value>(),
            "alertUrl": alert.map(|(channel, message)| message_url(guild_id, &channel, &message)),
            "links": match member {
                Some(id) => self.describe_links(&lookups, &links, id).await,
                None => json!([]),
            },
        });

        if let (Value::Object(described), Value::Object(more)) = (&mut described, more) {
            described.extend(more);
        }

        Ok(described)
    }

    /// Names kinds of signals. One that no app declares anymore keeps the last name it had.
    pub(super) async fn kind_names(
        &self,
        kinds: BTreeSet<&str>,
    ) -> Result<HashMap<String, String>, Failure> {
        let label = |kind: &str| self.app.kind_label(&self.settings, kind);
        let mut names: HashMap<String, String> = kinds
            .into_iter()
            .map(|kind| (kind.to_owned(), label(kind)))
            .collect();
        let gone: Vec<String> = names
            .iter()
            .filter(|(kind, name)| kind == name)
            .filter(|(kind, _)| !kind.starts_with("repaint."))
            .map(|(kind, _)| kind.clone())
            .collect();
        if gone.is_empty() {
            return Ok(names);
        }

        let mut connection = self.app.database.get().await?;
        let declared: Vec<(String, Value)> = plugin_kind_version::table
            .filter(plugin_kind_version::guild_id.eq(self.guild.id.to_string()))
            .filter(plugin_kind_version::kind.eq_any(gone))
            .order(plugin_kind_version::version)
            .select((plugin_kind_version::kind, plugin_kind_version::declaration))
            .load(&mut connection)
            .await?;

        for (kind, declaration) in declared {
            if let Some(declared) = PluginKind::saved(declaration) {
                names.insert(kind, declared.label);
            }
        }

        Ok(names)
    }

    /// Gets what plugins' signals are written with, by the signals' IDs.
    async fn plugin_lines(
        &self,
        signals: impl Iterator<Item = &StoredSignal>,
    ) -> Result<HashMap<i32, PluginKind>, Failure> {
        let made: Vec<_> = signals
            .filter_map(|signal| {
                let version = signal.plugin_kind_version?;
                let app = signal.plugin_app_id.as_deref()?;
                Some((signal.id, (app, signal.kind.as_str(), version)))
            })
            .collect();
        if made.is_empty() {
            return Ok(HashMap::new());
        }

        let apps = made.iter().map(|(_, (app, ..))| *app);
        let kinds = made.iter().map(|(_, (_, kind, _))| *kind);

        let mut connection = self.app.database.get().await?;
        let rows: Vec<(String, String, i32, Value)> = plugin_kind_version::table
            .filter(plugin_kind_version::guild_id.eq(self.guild.id.to_string()))
            .filter(plugin_kind_version::app_id.eq_any(apps.collect::<BTreeSet<_>>()))
            .filter(plugin_kind_version::kind.eq_any(kinds.collect::<BTreeSet<_>>()))
            .select((
                plugin_kind_version::app_id,
                plugin_kind_version::kind,
                plugin_kind_version::version,
                plugin_kind_version::declaration,
            ))
            .load(&mut connection)
            .await?;

        let declared: HashMap<_, _> = rows
            .iter()
            .filter_map(|(app, kind, version, declaration)| {
                let declared = PluginKind::saved(declaration.clone())?;
                Some(((app.as_str(), kind.as_str(), *version), declared))
            })
            .collect();

        let lines = made.into_iter();

        Ok(lines
            .filter_map(|(id, key)| Some((id, declared.get(&key)?.clone())))
            .collect())
    }

    /// Describes links to other accounts, where the viewer can read what made them.
    pub(super) async fn describe_links(
        &self,
        lookups: &Lookups,
        links: &[AccountLink],
        id: UserId,
    ) -> Value {
        let guild_id = self.guild.id;
        let mut described = Vec::new();
        for link in links
            .iter()
            .filter(|link| lookups.can_read(&link.channel_id))
        {
            let Some(other) = link.other(id) else {
                continue;
            };

            let is_banned = if lookups.sees_bans {
                self.app.is_banned(guild_id, other).await.ok()
            } else {
                None
            };
            described.push(json!({
                "id": link.id,
                "account": lookups.person(other),
                "pattern": link.pattern_name,
                "channel": lookups.channel(&link.channel_id),
                "messageUrl": message_url(guild_id, &link.channel_id, &link.message_id),
                "linkedAt": link.created_at.as_millisecond(),
                "isBanned": is_banned,
            }));
        }

        described.into()
    }
}

// What a case's messages say, which takes confirming one's age.

/// A signal's text, or why it isn't shown.
enum Shown {
    Text(String),
    Hidden(&'static str),
}

impl Context {
    /// Gets those of some messages whose text is shown to nobody.
    async fn withheld_messages(&self, ids: Vec<&str>) -> Result<HashSet<String>, Failure> {
        let mut connection = self.app.database.get().await?;
        let withheld: Vec<String> = detection_signal::table
            .filter(detection_signal::guild_id.eq(self.guild.id.to_string()))
            .filter(detection_signal::subject_type.eq(DetectionSubjectType::Message))
            .filter(detection_signal::subject_id.eq_any(ids))
            .filter(sql::<Bool>("jsonb_exists(evidence, 'withheld')"))
            .select(detection_signal::subject_id)
            .load(&mut connection)
            .await?;

        Ok(withheld.into_iter().collect())
    }

    /// Gets what a case's signals say, or nothing until the viewer confirms their age.
    async fn case_texts(&self, detail: &CaseDetail) -> Result<Option<Vec<(i32, Shown)>>, Refusal> {
        if self.app.age_confirmation(self.actor).await?.is_none() {
            return Ok(None);
        }

        // Asked from Discord, so a role that was taken away a moment ago counts.
        let viewer = self.fresh_viewer().await?;
        let listed: Vec<_> = listed_signals(detail).map(|(signal, _)| signal).collect();
        let is_message =
            |signal: &StoredSignal| signal.subject_type == DetectionSubjectType::Message;
        let messages: BTreeSet<_> = listed
            .iter()
            .filter(|signal| is_message(signal))
            .map(|signal| signal.subject_id.as_str())
            .collect();
        let withheld = self
            .withheld_messages(messages.into_iter().collect())
            .await?;

        let lines = self.plugin_lines(listed.iter().copied()).await?;
        let channels = listed.iter().filter_map(|signal| signal.channel_id.clone());
        let lookups = self.lookups(viewer, [], channels, NAME_TIME).await;
        let content_since = content_since(&self.settings);

        let hidden = |signal: &StoredSignal| {
            // What was withheld stays so for everyone, whatever else is true of the viewer.
            if signal.evidence.get("withheld").is_some()
                || is_message(signal) && withheld.contains(&signal.subject_id)
            {
                return Some("withheld");
            }
            if !signal.has_content() && signal.content_removed_at.is_none() {
                return None;
            }

            // Names, and what plugins write about a member, were posted in no channel.
            let has_no_channel = signal.evidence["account_surfaces"].is_array()
                || signal.source == SignalSource::Plugin;
            let channel_id = signal.channel_id.as_ref();
            let can_read = || channel_id.is_some_and(|id| lookups.can_read(id));
            if !has_no_channel && !can_read() {
                return Some("no_access");
            }

            let is_old = !detail.case.is_open() && signal.observed_at < content_since;

            (is_old || signal.content_removed_at.is_some()).then_some("removed")
        };

        let text = |signal: &StoredSignal| {
            let content = signal.content.as_ref()?;
            let fields = content["fields"].as_object();
            let has_fields = fields.is_some_and(|fields| !fields.is_empty());
            let line = lines.get(&signal.id).filter(|_| has_fields);
            let text = match line {
                Some(line) => line.line(&signal.evidence, Some(content)),
                None => content["text"].as_str()?.to_owned(),
            };

            (!text.is_empty()).then_some(text)
        };

        let texts = listed.iter().filter_map(|signal| {
            let shown = match hidden(signal) {
                Some(why) => Shown::Hidden(why),
                None => Shown::Text(text(signal)?),
            };
            Some((signal.id, shown))
        });

        Ok(Some(texts.collect()))
    }

    pub(super) async fn case_content(&self, id: &str) -> Answered {
        let id = read_record(id, "caseId")?;
        if self.app.age_confirmation(self.actor).await?.is_none() {
            return Ok(json!({ "status": "unconfirmed" }));
        }
        let Some(detail) = self.app.load_case(&self.settings, id).await? else {
            return Ok(json!({ "status": "not_found" }));
        };
        let Some(texts) = self.case_texts(&detail).await? else {
            return Ok(json!({ "status": "unconfirmed" }));
        };

        let is_text = |(id, shown): &(i32, Shown)| matches!(shown, Shown::Text(_)).then_some(*id);

        // Noted before the answer leaves, so nobody is refused for what they were just sent.
        let sent: Vec<i32> = texts.iter().filter_map(is_text).collect();
        self.record_shown(id, &sent).await?;
        let signals = texts.iter().map(|(id, shown)| match shown {
            Shown::Text(text) => json!({ "id": id, "text": text, "hidden": null }),
            Shown::Hidden(why) => json!({ "id": id, "text": null, "hidden": why }),
        });

        Ok(json!({ "status": "shown", "signals": signals.collect::<Value>() }))
    }
}

// Reviewing a case.

const DISCORD_ONLY: &str = "This case has images, which the dashboard can't show. Confirm it from \
                            its alert in Discord.";

/// What confirming a case would do, by what the moderator was shown.
enum Decision {
    /// Everything, having seen these signals.
    Full(HashSet<i32>),
    /// Only deleting the messages, for this reason.
    DeletionsOnly(&'static str),
    /// Nothing, since only its alert shows all of it.
    DiscordOnly,
}

impl Decision {
    fn kind(&self) -> &'static str {
        match self {
            Self::Full(_) => "full",
            Self::DeletionsOnly(_) => "deletions_only",
            Self::DiscordOnly => "discord_only",
        }
    }

    fn note(&self) -> Option<&'static str> {
        match self {
            Self::Full(_) => None,
            Self::DeletionsOnly(why) => Some(why),
            Self::DiscordOnly => Some(DISCORD_ONLY),
        }
    }
}

const WITHHELD: &str = "Part of this case can't be shown to anyone, so confirming only deletes the \
                        flagged messages.";
const REMOVED: &str =
    "Some of this case's text has expired, so confirming only deletes the flagged messages.";
const UNCONFIRMED: &str = "To confirm the whole case, select Show flagged text and confirm your \
                           age. Until then, confirming only deletes the flagged messages.";
const UNSEEN: &str = "To confirm the whole case, select Show flagged text first. It counts for 30 \
                      minutes. Until then, confirming only deletes the flagged messages.";
const NO_ACCESS: &str = "You can't see a channel it was posted in, so confirming only deletes the \
                         flagged messages.";

impl Context {
    async fn decide(&self, detail: &CaseDetail) -> Result<Decision, Refusal> {
        let signals = detail.signals.iter().map(|(signal, _)| signal);
        let needed: HashSet<i32> = signals
            .clone()
            .filter(|signal| signal.has_content())
            .map(|signal| signal.id)
            .collect();

        // What stands in the way even of someone who was sent every text there is.
        match confirm_blocker(signals, &needed) {
            Some(Blocker::Media) => return Ok(Decision::DiscordOnly),
            Some(Blocker::Withheld) => return Ok(Decision::DeletionsOnly(WITHHELD)),
            Some(Blocker::Removed) => return Ok(Decision::DeletionsOnly(REMOVED)),
            Some(Blocker::Unseen) | None => {}
        }

        if needed.is_empty() {
            return Ok(Decision::Full(needed));
        }
        let Some(texts) = self.case_texts(detail).await? else {
            return Ok(Decision::DeletionsOnly(UNCONFIRMED));
        };

        let texts: HashMap<i32, Shown> = texts.into_iter().collect();
        let is_sent = |id: &i32| matches!(texts.get(id), Some(Shown::Text(_)));
        if !needed.iter().all(is_sent) {
            let is_hidden = |why: &str| {
                let mut needed = needed.iter();
                needed.any(|id| matches!(texts.get(id), Some(Shown::Hidden(own)) if *own == why))
            };

            // A signal past what a case's page lists was never sent either.
            return Ok(Decision::DeletionsOnly(if is_hidden("withheld") {
                WITHHELD
            } else if is_hidden("no_access") {
                NO_ACCESS
            } else if is_hidden("removed") {
                REMOVED
            } else {
                UNSEEN
            }));
        }

        let seen = self.read_shown(detail.case.id).await?;

        Ok(if needed.iter().all(|id| seen.contains(id)) {
            Decision::Full(needed)
        } else {
            Decision::DeletionsOnly(UNSEEN)
        })
    }

    /// Describes what reviewing a case would do.
    pub(super) async fn review_plan(&self, id: &str) -> Answered {
        let id = read_record(id, "caseId")?;
        let viewer = self.fresh_viewer().await?;
        if !self.app.can_review_cases(&self.settings, &viewer) {
            return Ok(json!({ "status": "not_reviewer" }));
        }
        let Some(detail) = self.app.load_case(&self.settings, id).await? else {
            return Ok(json!({ "status": "not_found" }));
        };

        let case = &detail.case;
        if !matches!(
            case.status,
            DetectionCaseStatus::Open | DetectionCaseStatus::AutoResolved
        ) {
            return Ok(json!({ "status": "closed" }));
        }

        let decision = self.decide(&detail).await?;

        let mut runs = vec![];
        let mut dropped = vec![];
        let mut undoes = vec![];
        let mut cancels = vec![];
        for action in detail.actions.iter().filter(|action| is_shown(action)) {
            let name = action_name(action);
            let is_full = matches!(decision, Decision::Full(_));
            let status = action.status;
            if status == DetectionActionStatus::Proposed {
                if is_full || action.type_ == DetectionActionType::DeleteContent {
                    runs.push(name.clone())
                } else {
                    dropped.push(name.clone())
                }
            }

            match status {
                DetectionActionStatus::Proposed | DetectionActionStatus::Pending => {
                    cancels.push(name);
                }
                DetectionActionStatus::Succeeded | DetectionActionStatus::Running
                    if action.undo_status.is_none() && is_reversible(action) =>
                {
                    undoes.push(name);
                }
                _ => {}
            }
        }

        let signals = detail.signals.iter().map(|(signal, _)| signal);
        let messages: HashSet<&str> = signals
            .filter(|signal| signal.subject_type == DetectionSubjectType::Message)
            .map(|signal| signal.subject_id.as_str())
            .collect();
        let member = case.member_id.as_deref().and_then(|id| id.parse().ok());
        let mut flows = self.settings.data.detection.flows.iter();
        let gathers = flows
            .find(|flow| flow.id == case.flow_id)
            .map(|flow| flow.case_subject);

        Ok(json!({
            "status": "ready",
            "confirm": {
                "kind": decision.kind(),
                "note": decision.note(),
                "runs": runs,
                "dropped": dropped,
            },
            "dismiss": { "undoes": undoes, "cancels": cancels },
            "messages": messages.len(),
            "punishments": match member {
                Some(id) => self.punishments(&viewer, id).await?,
                None => json!([]),
            },
            "moveTargets": self.running_flows(|flow| {
                let is_alike = gathers.is_none_or(|gathers| flow.case_subject == gathers);
                flow.id != case.flow_id && is_alike
            }),
        }))
    }

    /// Lists the punishments a moderator can give someone, and what keeps them from the rest.
    async fn punishments(&self, viewer: &Member, id: UserId) -> Result<Value, Failure> {
        let app = &self.app;
        let settings = &self.settings;
        let is_member = app.discord.member(self.guild.id, id).await?.is_some();
        let own = app.cache.permissions(self.guild.id, viewer);
        let choices = PUNISHMENTS.iter().map(|action| {
            let (needed, name) = dashboard_permission(*action);
            let blocked = if !own.contains(needed) {
                Some(format!("You need the {name} permission."))
            } else if !is_member && *action != InfractionAction::Ban {
                Some(ONLY_A_BAN.to_owned())
            } else {
                None
            };

            json!({
                "action": action.name(),
                "blocked": blocked,
                "needsReason": settings.requires_reason(*action),
                "takesDuration": *action != InfractionAction::Kick,
                "defaultDuration": settings.default_expiration(*action),
            })
        });

        Ok(choices.collect())
    }

    pub(super) async fn review_case(&self, id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "snake_case")]
        enum Verdict {
            Confirm,
            Dismiss,
        }
        #[derive(Deserialize)]
        struct Input {
            verdict: Verdict,
            expected: Option<String>,
        }
        let id = read_record(id, "caseId")?;
        let Input { verdict, expected } = read(input)?;
        let viewer = self.viewer().await?;
        let confirmation = match verdict {
            Verdict::Dismiss => None,
            Verdict::Confirm => {
                let Some(detail) = self.app.load_case(&self.settings, id).await? else {
                    return Ok(done(false, "This case no longer exists."));
                };

                let decision = self.decide(&detail).await?;
                if let Decision::DiscordOnly = decision {
                    return Ok(done(false, DISCORD_ONLY));
                }
                if expected.as_deref() != Some(decision.kind()) {
                    let message = "What confirming would do has changed. Check it again.";
                    return Ok(done(false, message));
                }

                Some(match decision {
                    Decision::Full(shown) => Confirmation::Full(shown),
                    _ => Confirmation::DeletionsOnly,
                })
            }
        };

        let is_confirmed = confirmation.is_some();
        let seen = confirmation.as_ref();
        let reply = self
            .app
            .review_case(&self.settings, &viewer, id, is_confirmed, seen)
            .await?;

        Ok(reply.into())
    }

    pub(super) async fn delete_case_messages(&self, id: &str) -> Answered {
        let id = read_record(id, "caseId")?;
        let viewer = self.viewer().await?;
        let settings = &self.settings;
        let surface = Surface::Dashboard;
        let deleted = self
            .app
            .delete_case_messages(settings, &viewer, id, surface);
        Ok(deleted.await?.into())
    }

    pub(super) async fn punish_case_member(&self, id: &str, input: &Value) -> Answered {
        let id = read_record(id, "caseId")?;
        let chosen = read_punishment(input)?;
        let viewer = self.viewer().await?;
        let settings = &self.settings;
        let surface = Surface::Dashboard;
        let punished = self
            .app
            .punish_case_member(settings, &viewer, id, chosen, surface);

        Ok(match punished.await? {
            Ok(outcome) => {
                let mut answer = told(&outcome.reply);
                answer["done"] = outcome.infraction.is_some().into();
                answer
            }
            Err(refusal) => refusal.into(),
        })
    }

    pub(super) async fn move_case(&self, id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            flow_id: String,
        }
        let id = read_record(id, "caseId")?;
        let Input { flow_id } = read(input)?;
        ensure(length(&flow_id) <= 32, "flowId")?;
        let viewer = self.viewer().await?;
        if !self.app.can_review_cases(&self.settings, &viewer) {
            let message = "Only AI Auto Moderation's reviewers can move cases.";
            return Ok(done(false, message));
        }

        let moved = self
            .app
            .move_case(&self.settings, id, &flow_id, viewer.id())
            .await?;

        Ok(match moved {
            MoveResult::NotFound => done(false, "This case no longer exists."),
            MoveResult::AlreadyClosed => done(false, "This case was already reviewed."),
            MoveResult::Refused(why) => {
                let why = move_refusal(MoveRefusal::key(why)).unwrap_or("it couldn't be moved");
                done(false, format!("The case stays where it is: {why}."))
            }
            MoveResult::Moved {
                case_id, member_id, ..
            } => {
                self.app.audit.record(Event {
                    target_id: member_id.and_then(|id| id.parse().ok()),
                    reference: Some(Reference::Case(case_id)),
                    note: Some("From the dashboard".to_owned()),
                    ..self.event(Action::CaseMoved)
                });
                done(true, "The case moved, and waits for review there.")
            }
        })
    }

    fn event(&self, action: Action) -> Event {
        Event::new(self.guild.id, action, Actor::moderator(self.actor))
    }
}

// Flagging something by hand.

/// What a moderator flags.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Target {
    Member(UserId),
    Message(GuildId, ChannelId, MessageId),
}

impl Target {
    /// Reads a member's ID or mention, or a message's link.
    pub(super) fn read(text: &str) -> Option<Self> {
        fn id<Id: std::str::FromStr>(text: &str) -> Option<Id> {
            let is_id = (17..=20).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit());
            text.parse().ok().filter(|_| is_id)
        }
        let text = trim(text);
        let text = text.strip_prefix('<').unwrap_or(text);
        let text = text.strip_suffix('>').unwrap_or(text);
        if let Some(path) = text.strip_prefix("https://") {
            let path = path
                .strip_prefix("ptb.")
                .or(path.strip_prefix("canary."))
                .unwrap_or(path);
            let path = path
                .strip_prefix("discord.com")
                .or(path.strip_prefix("discordapp.com"))?;
            let mut ids = path.strip_prefix("/channels/")?.split('/');
            let message = Self::Message(id(ids.next()?)?, id(ids.next()?)?, id(ids.next()?)?);

            return ids.next().is_none().then_some(message);
        }

        let text = text.strip_prefix('@').unwrap_or(text);

        id(text.strip_prefix('!').unwrap_or(text)).map(Self::Member)
    }
}

impl Context {
    pub(super) async fn flag(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            flow_id: String,
            target: String,
            reason: Option<String>,
        }
        let Input {
            flow_id,
            target,
            reason,
        } = read(input)?;
        ensure(length(&flow_id) <= 32, "flowId")?;
        ensure(length(&target) <= 200, "target")?;

        let reason = typed(reason, 500, "reason")?;
        let app = &self.app;
        let guild_id = self.guild.id;
        let viewer = self.viewer().await?;
        if !app.can_review_cases(&self.settings, &viewer) {
            return Ok(done(false, "Only AI Auto Moderation's reviewers can flag."));
        }

        let (member_id, message) = match Target::read(&target) {
            None => return Ok(done(false, "Enter a member's ID or a message's link.")),
            Some(Target::Member(id)) => match app.discord.user(id).await? {
                Some(user) => (user.id, None),
                None => return Ok(done(false, "Discord has no such user.")),
            },
            Some(Target::Message(server, channel_id, id)) => {
                let can_read =
                    server == guild_id && app.can_read_channel(guild_id, channel_id, &viewer).await;
                let message = if can_read {
                    app.discord.message(channel_id, id).await?
                } else {
                    None
                };

                // The same words for a channel they can't read as for one that isn't here.
                let Some(message) = message else {
                    let message = "That message isn't one you can read in this server.";
                    return Ok(done(false, message));
                };

                (message.author.id, Some((channel_id, id)))
            }
        };

        let text = reason.as_deref();
        let flagged = app
            .flag(
                &self.settings,
                &flow_id,
                viewer.id(),
                member_id,
                message,
                text,
            )
            .await?;

        let refusal = match flagged {
            FlagResult::Flagged { case_id, .. } => {
                // A reason about a message stays on the case, for those who can read the message.
                let note = reason.filter(|_| message.is_none());
                app.audit.record(Event {
                    target_id: Some(member_id),
                    channel_id: message.map(|(channel_id, _)| channel_id),
                    reference: Some(Reference::Case(case_id)),
                    note: Some(note.unwrap_or_else(|| "From the dashboard".to_owned())),
                    ..self.event(Action::CaseFlagged)
                });
                return Ok(done(true, "Flagged. The case waits for review."));
            }
            FlagResult::Off => "AI Auto Moderation is off.",
            FlagResult::NoFlow => "That flow isn't running.",
            FlagResult::QueueFull => "The case queue is full. Review some cases first.",
            FlagResult::StorageFull => "AI Auto Moderation's storage is full.",
            FlagResult::Rejected => "That couldn't be flagged.",
        };

        Ok(done(false, refusal))
    }
}

// Links between accounts.

impl Context {
    pub(super) async fn remove_link(&self, id: &str) -> Answered {
        let id = read_record(id, "linkId")?;
        let app = &self.app;
        let guild_id = self.guild.id;
        let viewer = self.viewer().await?;
        let mut link = app.account_link(guild_id, id).await?;
        let channel_id = link.as_ref().and_then(|link| link.channel_id.parse().ok());
        let can_read = match channel_id {
            Some(channel_id) => app.can_read_channel(guild_id, channel_id, &viewer).await,
            None => false,
        };

        // The same words for a link they may not see as for one that isn't there.
        let Some(link) = link.take_if(|_| can_read) else {
            return Ok(done(false, "There's no such link."));
        };

        let which = RemovedLinks::One(id);
        app.remove_account_links(&self.settings, which).await?;
        let other = &link.second_id;
        let pattern = &link.pattern_name;
        app.audit.record(Event {
            target_id: link.first_id.parse().ok(),
            note: Some(format!("And {other}, linked by \"{pattern}\"")),
            ..self.event(Action::LinkRemoved)
        });

        Ok(done(true, "Removed the link."))
    }

    pub(super) async fn remove_pattern_links(&self, pattern_id: &str) -> Answered {
        ensure(length(pattern_id) <= 32, "patternId")?;
        let which = RemovedLinks::Pattern(pattern_id);
        let count = self.app.remove_account_links(&self.settings, which).await?;
        if count > 0 {
            self.app.audit.record(Event {
                count: i32::try_from(count).ok(),
                note: Some("Every link one alt pattern made".to_owned()),
                ..self.event(Action::LinkRemoved)
            });
        }

        let links = plural(count as u64, "link", "links");

        Ok(done(true, format!("Removed {links}.")))
    }

    pub(super) fn test_pattern(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            pattern: String,
            text: String,
        }
        let Input { pattern, text } = read(input)?;
        ensure(length(&pattern) <= 1_024, "pattern")?;
        ensure(length(&text) <= 8_000, "text")?;
        let alone = AltPattern {
            id: String::new(),
            name: "this one".to_owned(),
            pattern,
            senders: Vec::new(),
            channel_id: None,
            enabled: true,
        };
        if let Some(problem) = find_alt_pattern_problem(std::slice::from_ref(&alone)) {
            return Ok(json!({ "status": "invalid", "problem": problem }));
        }

        // The text is taken as someone else's, so the viewer is the sender that's left out.
        let found = test_alt_pattern(&alone.pattern, &text, self.actor.get());

        Ok(match found {
            Some(accounts) => json!({ "status": "matched", "accounts": accounts }),
            None => json!({ "status": "no_match" }),
        })
    }
}

// Member reports.

fn describe_deletion(source: Option<MessageDeletionSource>) -> &'static str {
    use MessageDeletionSource::{Author, Ban, Bot, Moderator, Repaint, Reviewer, Unknown};
    match source {
        Some(Repaint) => "Deleted by Repaint",
        Some(Reviewer | Moderator) => "Deleted by a moderator",
        Some(Bot) => "Deleted by a bot",
        Some(Ban) => "Deleted by a ban",
        Some(Author) => "Deleted by its author or a bot",
        Some(Unknown) | None => "Deleted",
    }
}

fn read_part(name: &str) -> Result<Part, Refusal> {
    match name {
        "original" => Ok(Part::Original),
        "reference" => Ok(Part::Reference),
        _ => Err(Refusal::BadRequest("which: Invalid input".to_owned())),
    }
}

impl Context {
    async fn find_report(&self, id: i32) -> Result<Option<MessageReport>, Failure> {
        let mut connection = self.app.database.get().await?;
        let report = message_report::table
            .find((id, self.guild.id.to_string()))
            .first(&mut connection)
            .await;
        Ok(report.optional()?)
    }

    pub(super) async fn report(&self, id: &str) -> Answered {
        let id = read_record(id, "reportId")?;
        let Some(report) = self.find_report(id).await? else {
            return Ok(Value::Null);
        };

        let viewer = self.fresh_viewer().await?;
        let is_pending = report.status == MessageReportStatus::Pending;
        let can_review = is_pending && reports::can_review(&viewer, &self.settings);

        let mut reporters = vec![report.reported_by.to_string()];
        reporters.extend(report.additional_reporters.iter().flatten().cloned());
        let omitted = reporters.len().saturating_sub(MAX_LISTED_REPORTERS);
        reporters.truncate(MAX_LISTED_REPORTERS);

        let mut people = reporters.clone();
        people.push(report.author_id.to_string());
        people.extend(report.reference_author_id.map(|id| id.0.to_string()));
        people.extend(report.message_deleted_by.clone());
        people.extend(report.reference_deleted_by.clone());
        people.extend(report.resolved_by.clone());
        let punishments = if can_review {
            self.punishments(&viewer, report.author_id).await?
        } else {
            json!([])
        };
        let lookups = self.lookups(viewer, people, [], NAME_TIME).await;

        let describe_deleted = |is_deleted: bool, source, by: &Option<String>| {
            is_deleted.then(|| {
                let text = describe_deletion(source);
                json!({ "text": text, "by": lookups.someone(by.as_deref()) })
            })
        };

        let source = report.message_deleted_source;
        let by = &report.message_deleted_by;
        let attachments = |urls: &Option<Vec<String>>| urls.as_ref().map_or(0, Vec::len);
        let mut messages = vec![json!({
            "which": "original",
            "url": report.message_url,
            "channel": lookups.channel(report.channel_id),
            "author": lookups.person(report.author_id),
            "postedAt": report.message_created_at.as_millisecond(),
            "deletion": describe_deleted(report.message_deleted, source, by),
            "attachments": attachments(&report.attachment_urls),
            "editedAt": milliseconds(report.message_edited_at),
        })];

        if let (Some(url), Some(channel_id)) = (&report.reference_url, report.reference_channel_id)
        {
            let source = report.reference_deleted_source;
            let by = &report.reference_deleted_by;
            messages.push(json!({
                "which": "reference",
                "url": url,
                "channel": lookups.channel(channel_id.0),
                "author": report.reference_author_id.map(|id| lookups.person(id.0)),
                "postedAt": milliseconds(report.reference_created_at),
                "deletion": describe_deleted(report.reference_deleted, source, by),
                "attachments": attachments(&report.reference_attachment_urls),
                "editedAt": null,
            }));
        }

        let closed = report.resolved_at.map(|at| {
            let by = lookups.someone(report.resolved_by.as_deref());
            json!({ "by": by, "at": at.as_millisecond() })
        });
        let review =
            report
                .review_channel_id
                .zip(report.review_message_id)
                .map(|(channel, message)| {
                    message_url(
                        self.guild.id,
                        &channel.0.to_string(),
                        &message.0.to_string(),
                    )
                });

        Ok(json!({
            "id": report.id,
            "status": report.status.name(),
            "messages": messages,
            "reporters": reporters.iter().map(|id| lookups.person(id)).collect::<Value>(),
            "omittedReporters": omitted,
            "reportedAt": report.reported_at.as_millisecond(),
            "autoDisregardAt": milliseconds(report.auto_disregard_at.filter(|_| is_pending)),
            "closed": closed,
            "reviewUrl": review,
            "canReview": can_review,
            "punishments": punishments,
        }))
    }

    pub(super) async fn report_content(&self, id: &str) -> Answered {
        let id = read_record(id, "reportId")?;
        if self.app.age_confirmation(self.actor).await?.is_none() {
            return Ok(json!({ "status": "unconfirmed" }));
        }
        let Some(report) = self.find_report(id).await? else {
            return Ok(json!({ "status": "not_found" }));
        };

        // A closed report's text stays in Discord's review message.
        if report.status != MessageReportStatus::Pending {
            return Ok(json!({ "status": "closed" }));
        }

        let text = report.message_content;
        let edited = report.message_edited_content;
        let mut stored = vec![(
            "original",
            report.message_id.to_string(),
            report.channel_id,
            text,
            edited,
        )];

        if let (Some(id), Some(channel_id)) = (report.reference_id, report.reference_channel_id) {
            let text = report.reference_content;
            stored.push(("reference", id.0.to_string(), channel_id.0, text, None));
        }

        let ids = stored.iter().map(|(_, id, ..)| id.as_str()).collect();
        let withheld = self.withheld_messages(ids).await?;
        let viewer = self.fresh_viewer().await?;
        let mut messages = Vec::new();
        for (which, id, channel_id, text, edited) in &stored {
            let hidden = if withheld.contains(id) {
                Some("withheld")
            } else if self
                .app
                .can_read_channel(self.guild.id, *channel_id, &viewer)
                .await
            {
                None
            } else {
                Some("no_access")
            };

            messages.push(json!({
                "which": which,
                "text": text.as_ref().filter(|_| hidden.is_none()),
                "editedText": edited.as_ref().filter(|_| hidden.is_none()),
                "hidden": hidden,
            }));
        }

        let is_shown = messages[0]["hidden"].is_null();

        Ok(json!({
            "status": "shown",
            "messages": messages,
            "reason": report.report_reason.filter(|_| is_shown),
        }))
    }

    pub(super) async fn review_report(&self, id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            action: String,
        }
        let id = read_record(id, "reportId")?;
        let review = match read::<Input>(input)?.action.as_str() {
            "resolve" => reports::Review::Resolve,
            "disregard" => reports::Review::Disregard,
            _ => return Err(Refusal::BadRequest("action: Invalid input".to_owned())),
        };
        let viewer = self.viewer().await?;
        let reply = self.app.review_report(&self.settings, id, review, &viewer);

        Ok(told(&reply.await?))
    }

    pub(super) async fn delete_reported(&self, id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            which: String,
        }
        let id = read_record(id, "reportId")?;
        let part = read_part(&read::<Input>(input)?.which)?;
        let viewer = self.viewer().await?;
        let reply = self.app.delete_reported(&self.settings, id, part, &viewer);

        Ok(told(&reply.await?))
    }

    pub(super) async fn punish_reported(&self, id: &str, input: &Value) -> Answered {
        let id = read_record(id, "reportId")?;
        let chosen = read_punishment(input)?;
        let viewer = self.viewer().await?;
        let reply = self
            .app
            .punish_reported(&self.settings, id, &viewer, chosen, true);
        Ok(told(&reply.await?))
    }
}

// Ban requests.

impl Context {
    pub(super) async fn ban_request(&self, id: &str) -> Answered {
        let id = read_record(id, "requestId")?;

        let mut connection = self.app.database.get().await?;
        let request: Option<BanRequest> = ban_request::table
            .find((id, self.guild.id.to_string()))
            .first(&mut connection)
            .await
            .optional()?;
        drop(connection);

        let Some(request) = request else {
            return Ok(Value::Null);
        };

        let viewer = self.fresh_viewer().await?;
        let is_pending = request.status == BanRequestStatus::Pending;
        let can_review = is_pending && ban_requests::can_review(&viewer, &self.settings);
        let mut people = [request.target_id, request.requested_by]
            .map(|id| id.to_string())
            .to_vec();
        people.extend(request.resolved_by.clone());
        let lookups = self.lookups(viewer, people, [], NAME_TIME).await;

        let closed = request.resolved_at.map(|at| {
            json!({
                "by": lookups.someone(request.resolved_by.as_deref()),
                "at": at.as_millisecond(),
                "reason": request.review_reason,
            })
        });

        let webhook = self.settings.data.ban_requests.webhook.as_ref();
        let review = webhook
            .zip(request.review_message_id)
            .map(|(webhook, message)| {
                message_url(self.guild.id, &webhook.channel_id, &message.0.to_string())
            });

        Ok(json!({
            "id": request.id,
            "status": request.status.name(),
            "member": lookups.person(request.target_id),
            "requestedBy": lookups.person(request.requested_by),
            "reason": request.reason,
            "requestedAt": request.requested_at.as_millisecond(),
            "banEndsAt": milliseconds(request.expires_at),
            "isTimedOut": is_pending && request.target_timed_out,
            "closed": closed,
            "reviewUrl": review,
            "canReview": can_review,
        }))
    }

    pub(super) async fn review_ban_request(&self, id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            action: String,
            reason: Option<String>,
        }
        let id = read_record(id, "requestId")?;
        let Input { action, reason } = read(input)?;
        let Some(review) = ban_requests::Review::read(&action) else {
            return Err(Refusal::BadRequest("action: Invalid input".to_owned()));
        };

        let reason = typed(reason, 1_024, "reason")?;
        let viewer = self.viewer().await?;
        let reason = reason.as_deref();
        let reply = self
            .app
            .review_ban_request(&self.settings, id, review, &viewer, reason)
            .await?;

        Ok(told(&reply))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_to_flag() {
        let member = Target::Member(UserId::new(11_111_111_111_111_111));
        for text in [
            "11111111111111111",
            " <@11111111111111111>",
            "<@!11111111111111111>",
        ] {
            assert_eq!(Target::read(text).as_ref(), Some(&member));
        }

        let link = "https://ptb.discord.com/channels/22222222222222222/33333333333333333/44444444444444444";
        let message = Target::Message(
            GuildId::new(22_222_222_222_222_222),
            ChannelId::new(33_333_333_333_333_333),
            MessageId::new(44_444_444_444_444_444),
        );
        assert_eq!(Target::read(link), Some(message));
        assert_eq!(Target::read(&format!("{link}/5")), None);
        assert_eq!(Target::read("https://example.com/channels/1/2/3"), None);
        assert_eq!(Target::read("1234"), None);
    }

    #[test]
    fn describes_what_moderators_did() {
        let describe = |data: Value| describe_moderator(&data);
        let deleted = json!({
            "action": "delete",
            "through": "dashboard",
            "message_ids": ["1"],
            "not_allowed": 2,
            "failed": 0,
        });

        let text = "Deleted 1 message from the dashboard (2 not allowed)";
        assert_eq!(describe(deleted), text);
        let outside =
            json!({ "action": DELETED_OUTSIDE, "message_ids": ["1", "2"], "source": "Bot" });
        let text = "2 flagged messages were deleted in Discord by a bot";
        assert_eq!(describe(outside), text);
        let punished = json!({ "action": "punish", "through": "alert", "punishment": "Mute" });
        assert_eq!(describe(punished), "Punished from the alert: Mute");
    }

    #[test]
    fn says_what_is_withheld() {
        let evidence = json!({ "withheld": "unchecked", "images": "sexual" });
        assert_eq!(describe_withheld(&evidence).len(), 2);
        let linked = json!({ "linked": true, "images": "sexual" });
        assert!(describe_withheld(&linked).is_empty());
        let read = json!({ "read_for": ["copied", "peak", "unknown"] });
        let text = "Likelier to be scanned because another member had just posted nearly the same, \
                    and its channel was peaking.";
        assert_eq!(describe_read_for(&read).as_deref(), Some(text));
    }
}
