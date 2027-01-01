//! AI Auto Moderation: signals about members and messages, the cases that flows make of them, and
//! what's done about those.

/// Changes a server's cases in a transaction. A lock keeps others from changing them at the same
/// time, so there's never a second open case about something, or one more than the plan allows.
///
/// This is a macro since the compiler can't tell that a generic async closure's future may move
/// between threads.
macro_rules! change_cases {
    ($app:expr, $settings:expr, |$work:ident| $body:block) => {{
        use diesel_async::AsyncConnection as _;

        let (app, settings) = ($app, $settings);
        // Waiting for the lock takes a connection, and a busy server would take them all.
        let mut turn = app.detecting.changing.join(settings.id);
        turn.come().await;
        let mut connection = app.database.get().await?;
        let changed = connection
            .transaction(async |connection| {
                let key = format!("detection:{}", settings.id);
                $crate::lib::utils::lock_key(connection, &key).await?;
                let context = $crate::lib::detection::Context::new(settings);
                let mut work =
                    $crate::lib::detection::cases::Work::begin(connection, &context).await?;
                let result = {
                    let $work = &mut work;
                    $crate::lib::detection::queries(async { $body }).await?
                };
                let dropped = work.finish().await?;
                Ok::<_, diesel::result::Error>((result, dropped))
            })
            .await;
        match changed {
            Ok((result, dropped)) => {
                if dropped > 0 {
                    app.report_dropped_notices(settings.id);
                }
                Ok(result)
            }
            Err(error) => Err($crate::lib::handling::Failure::from(error)),
        }
    }};
}

mod accounts;
mod actions;
mod alerts;
mod cases;
mod flow_test;
mod joins;
mod queue;
mod review;
mod risk;
mod sampling;
mod scanner;
mod scanning;
mod skips;
mod store;
mod upkeep;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, NullableExpressionMethods, QueryDsl, dsl::count_star,
};
use diesel_async::RunQueryDsl;
use futures_util::future::join_all;
use jiff::{SignedDuration, Timestamp};
use repaint_config::{
    detection::{
        CUSTOM_KIND_PREFIX, CaseSubject, Detection, Flow, KnownKind, MESSAGE_REPORT,
        MODERATOR_FLAG, MemberFacts, SignalFacts, Source, Subject, SubjectKind,
    },
    instance::{self, PluginApi},
    tiers::{Limit, ServerLimits, StorageKind},
};
use repaint_database::tables::infraction;
use serde_json::json;
use tokio::time::Instant;
use twilight_model::channel::ChannelType;

use crate::{
    app::App,
    lib::{
        dashboard::Counts,
        error_log::{Problem, Report},
        handling::{Failure, Place},
        settings::GuildSettings,
        utils::{Busy, ChannelId, GuildId, Lines, MessageId, Recent, UserId, lock},
        variables::time,
    },
};

pub use accounts::{Accounts, Presence};
pub use actions::Changes;
pub use actions::is_reversible;
pub use alerts::{
    ChannelProblem, DELETED_OUTSIDE, action_name, action_state, describe_code, describe_gap,
    describe_state, is_discord_media, is_shown, status_text,
};
pub use cases::{Actor, Case, CaseResult, MoveRefusal};
pub use flow_test::test_flows;
pub use joins::{AccountLink, RemovedLinks, test_alt_pattern};
pub use review::{CASE_PUNISH_FORM, CaseAction, CaseReply, Surface};
pub use scanning::{content_since, redis_failed};
pub use skips::SkippedMessage;
pub use store::{
    Action as CaseStep, Blocker, CaseDetail, CaseEvent, Confirmation, FlagResult, MoveResult,
    NewGap, NewSignal, Observation, Producer, ReviewResult, SignalResult, StoredSignal, Submission,
    confirm_blocker, plugin_status,
};

/// Tells the compiler how the steps of a change fail.
fn queries<T, Work: Future<Output = diesel::QueryResult<T>>>(work: Work) -> Work {
    work
}

/// What changes to a server's cases go by.
pub struct Context {
    pub guild: GuildId,
    /// The same, as it's saved.
    pub guild_id: String,
    pub settings: Arc<GuildSettings>,
    pub now: Timestamp,
}

impl Context {
    pub fn new(settings: &Arc<GuildSettings>) -> Self {
        Self {
            guild: settings.id,
            guild_id: settings.id.to_string(),
            settings: Arc::clone(settings),
            now: Timestamp::now(),
        }
    }

    pub fn detection(&self) -> &Detection {
        &self.settings.data.detection
    }

    pub fn limits(&self) -> &ServerLimits {
        &self.settings.plan.limits
    }

    pub fn limit(&self, limit: Limit) -> i64 {
        self.settings.limit(limit)
    }

    /// Gets a flow, whether it runs or not.
    pub fn flow(&self, id: &str) -> Option<&Flow> {
        self.detection().flows.iter().find(|flow| flow.id == id)
    }

    pub fn running_flows(&self) -> impl Iterator<Item = &Flow> {
        let limit = self.limit(Limit::DetectionFlows) as usize;
        self.detection().running_flows(limit)
    }

    pub fn running_flow(&self, id: &str) -> Option<&Flow> {
        self.running_flows().find(|flow| flow.id == id)
    }

    pub fn known_kind(&self, kind: &str) -> Option<KnownKind> {
        self.detection().known_kind(kind, self.limits())
    }

    /// What a case's flow gathers by. One whose flow is gone gathered by member, as most do.
    pub fn case_subject(&self, case: &Case) -> CaseSubject {
        let flow = self.flow(&case.flow_id);
        flow.map_or(CaseSubject::Member, |flow| flow.case_subject)
    }
}

/// What AI Auto Moderation remembers while it runs.
pub struct Detecting {
    /// The apps that whoever runs Repaint registered, and how long they get for changes.
    pub plugins: PluginApi,
    pub instance: instance::Detection,
    /// Cases whose alert is being sent.
    alerts: Lines<(GuildId, i32)>,
    /// Members who are being punished, so one cooldown counts for all.
    punishing: Lines<(GuildId, UserId)>,
    settlements: Lines<GuildId>,
    /// Servers whose cases are being changed.
    changing: Lines<GuildId>,
    /// The keys of risk signals that are stored, since a check finds the same with each message.
    sent_risks: Recent<(GuildId, String)>,
    settling: Mutex<HashMap<GuildId, actions::Queued>>,
    destinations: Mutex<alerts::Destinations>,
    /// Cases whose score mentioned moderators lately.
    mentioned: Recent<(GuildId, i32)>,
    maintaining: Busy<()>,
    /// Servers that were told their storage is nearly full.
    low: Mutex<HashSet<GuildId>>,
    full: Mutex<HashSet<GuildId>>,
    /// The day that what's kept by the day was last looked through.
    swept_day: Mutex<String>,
    /// How many members plugins had looked up in each server, and since when.
    lookups: Mutex<HashMap<GuildId, (Instant, u32)>>,
    watching: risk::Watching,
    joining: joins::Joining,
    pub scans: scanning::Scans,
    accounts: Accounts,
}

/// The most cases whose mentions are remembered.
const MAX_MENTIONED: usize = 10_000;

/// The most risk signals that are remembered.
const MAX_SENT_RISKS: usize = 50_000;

/// How many members a server's plugins can have looked up in a minute.
const LOOKUPS_PER_MINUTE: u32 = 60;

/// How much of the storage may be used before a server is told again that it's nearly full.
const CONTENT_ROOM: f64 = 0.9;

impl Detecting {
    /// Whether there's a key for comparing members' profiles.
    pub fn has_account_key(&self) -> bool {
        self.accounts.has_key()
    }

    pub fn new(instance: instance::Detection, plugins: PluginApi, accounts: Accounts) -> Self {
        Self {
            scans: scanning::Scans::new(&instance),
            accounts,
            plugins,
            instance,
            alerts: Lines::default(),
            punishing: Lines::default(),
            settlements: Lines::default(),
            changing: Lines::default(),
            sent_risks: Recent::new(MAX_SENT_RISKS),
            settling: Mutex::default(),
            destinations: Mutex::default(),
            mentioned: Recent::new(MAX_MENTIONED),
            maintaining: Busy::default(),
            low: Mutex::default(),
            full: Mutex::default(),
            swept_day: Mutex::default(),
            lookups: Mutex::default(),
            watching: risk::Watching::default(),
            joining: joins::Joining::default(),
        }
    }

    /// Takes one of a server's lookups, if any are left this minute.
    fn take_lookup(&self, guild_id: GuildId) -> bool {
        let mut lookups = lock(&self.lookups);
        lookups.retain(|_, (since, _)| since.elapsed() < Duration::from_secs(60));
        let (_, spent) = lookups.entry(guild_id).or_insert((Instant::now(), 0));
        *spent += 1;
        *spent <= LOOKUPS_PER_MINUTE
    }
}

/// Sorts out which cases changed, and how.
fn changes(cases: &[CaseResult]) -> Changes {
    let ids = |test: fn(&CaseResult) -> bool| {
        let cases = cases.iter().filter(|case| test(case));
        cases.map(|case| case.case_id).collect()
    };
    let mut changes = Changes {
        changed: ids(|_| true),
        banded: ids(|case| case.alerts_band.is_some()),
        escalated: ids(|case| case.escalates),
    };
    let expired = cases.iter().filter_map(|case| case.expired_case_id);
    changes.changed.extend(expired);

    changes
}

impl App {
    /// Takes what a check found: stores it, decides on cases, and has what they do run.
    pub async fn submit_signals(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        producer: &Producer,
        observation: &Observation,
    ) -> Result<Submission, Failure> {
        let is_plugin = matches!(producer, Producer::Plugin(_));
        let facts = self
            .gather_facts(settings, &observation.signals, is_plugin)
            .await;
        let done = self
            .store_observation(settings, producer, observation, &facts)
            .await?;
        self.report_submission(settings, is_plugin, observation, &done);

        if !done.cases.is_empty() {
            // Nothing waits for that here.
            drop(self.settle_cases(settings.id, changes(&done.cases)));
        }

        if done.is_storage_full {
            self.check_detection_storage_soon(settings);
        }

        Ok(done)
    }

    fn report_submission(
        &self,
        settings: &GuildSettings,
        is_plugin: bool,
        observation: &Observation,
        done: &Submission,
    ) {
        let stored = done.signals.iter().filter(|result| result.is_stored());
        let counts = Counts {
            signals: stored.count() as i64,
            not_checked: observation.gaps.len() as i64 - done.rejected_gaps as i64,
            ..Counts::default()
        };
        self.dashboard.live.count(settings.id, counts, None);
        let record = |problem, operation: &str| {
            self.errors
                .record(Report::new(settings.id, problem, operation));
        };
        for flow in &done.full_flows {
            let operation = format!("Open a case for the flow \"{flow}\".");
            record(Problem::DetectionQueueFull, &operation);
        }

        for flow in &done.unrouted_flows {
            let operation = format!("Route from the flow \"{flow}\".");
            record(Problem::DetectionRouteTarget, &operation);
        }

        for (signal, result) in observation.signals.iter().zip(&done.signals) {
            // A plugin hears about its own from the API. A custom signal may just be gone.
            if let SignalResult::Rejected(reason) = result
                && !is_plugin
                && !signal.kind.starts_with(CUSTOM_KIND_PREFIX)
            {
                let failure = Failure::Other((*reason).to_owned());
                let operation = "Rejected a detection signal.";
                self.report(&failure, operation, Place::server(settings.id));
            }
        }

        let is_stripped =
            |result: &SignalResult| matches!(result, SignalResult::StoredWithoutContent(_));

        if done.signals.iter().any(is_stripped) && lock(&self.detecting.low).insert(settings.id) {
            let operation = "Keep flagged content with a new signal.";
            record(Problem::DetectionStorageLow, operation);
        }
    }

    /// Looks up what flows read about signals. What can't be found is left out, which keeps
    /// conditions about it from deciding.
    async fn gather_facts(
        &self,
        settings: &GuildSettings,
        signals: &[NewSignal],
        is_plugin: bool,
    ) -> Vec<Option<SignalFacts>> {
        let flows = settings
            .data
            .detection
            .flows
            .iter()
            .filter(|flow| flow.enabled);

        let reads: HashSet<String> = flows.flat_map(|flow| flow.analyze().reads).collect();
        if signals.is_empty() || reads.is_empty() {
            return Vec::new();
        }

        let guild_id = settings.id;
        let member_of = |signal: &NewSignal| -> Option<UserId> {
            let subject = &signal.subject;
            let id = match subject.kind {
                SubjectKind::Member => Some(&subject.id),
                _ => subject.member_id.as_ref(),
            };
            id.and_then(|id| id.parse().ok())
        };

        let ids: HashSet<UserId> = signals.iter().filter_map(member_of).collect();

        let reads_member = ["member.is_member", "member.joined_hours", "member.roles"]
            .iter()
            .any(|name| reads.contains(*name));
        let mut members = HashMap::new();
        if reads_member {
            let looked_up = ids.iter().map(async |id| {
                // An app names members by the hundred, so Discord is only asked about some of
                // those Repaint doesn't know.
                let is_known = self.cache.member(guild_id, *id).is_some();
                if is_plugin && !is_known && !self.detecting.take_lookup(guild_id) {
                    return None;
                }

                match self.discord.member(guild_id, *id).await {
                    Ok(member) => Some((*id, member)),
                    Err(error) => {
                        let operation = "Could not look up a member for a flow.";
                        self.report(&error.into(), operation, Place::server(guild_id));
                        None
                    }
                }
            });

            members.extend(join_all(looked_up).await.into_iter().flatten());
        }

        let mut counts = None;
        if reads.contains("member.active_infractions") {
            match self.count_active_infractions(guild_id, &ids).await {
                Ok(found) => counts = Some(found),
                Err(failure) => {
                    let operation = "Could not gather what flows read.";
                    self.report(&failure, operation, Place::server(guild_id));
                    return Vec::new();
                }
            }
        }

        let describe = |signal: &NewSignal| {
            let id = member_of(signal);
            let found = id.and_then(|id| members.get(&id));
            let counts = counts.as_ref().zip(id);
            let count = counts.map(|(counts, id)| counts.get(&id).copied().unwrap_or_default());
            let member = (found.is_some() || count.is_some()).then(|| {
                let member = found.and_then(Option::as_ref);
                MemberFacts {
                    is_member: found.map(Option::is_some),
                    joined_at: member
                        .and_then(|member| member.joined_at)
                        .map(|at| time(at).as_millisecond()),
                    role_ids: found.map(|_| {
                        let roles = member.into_iter().flat_map(|member| &member.roles);
                        roles.map(ToString::to_string).collect()
                    }),
                    active_infractions: count,
                }
            });

            let channel_id = signal
                .channel_id
                .as_ref()
                .and_then(|id| id.parse().ok())
                .filter(|_| reads.contains("signal.category_id"));
            let category_id = channel_id.and_then(|id| self.category_of(guild_id, id));

            (member.is_some() || category_id.is_some()).then_some(SignalFacts {
                member,
                category_id,
            })
        };

        signals.iter().map(describe).collect()
    }

    /// Gets a channel's category: `Some(None)` when it's in none, and none when that isn't known.
    fn category_of(&self, guild_id: GuildId, id: ChannelId) -> Option<Option<String>> {
        let mut channel = self.cache.channel(guild_id, id)?;

        // A thread's channel is between it and the category.
        for _ in 0..3 {
            let Some(parent_id) = channel.parent_id else {
                return Some(None);
            };
            channel = self.cache.channel(guild_id, parent_id)?;
            if channel.kind == ChannelType::GuildCategory {
                return Some(Some(parent_id.to_string()));
            }
        }

        None
    }

    async fn count_active_infractions(
        &self,
        guild_id: GuildId,
        ids: &HashSet<UserId>,
    ) -> Result<HashMap<UserId, i64>, Failure> {
        let goes_on = infraction::expires_at.is_null().or(infraction::expires_at
            .assume_not_null()
            .gt(Timestamp::now()));

        let mut connection = self.database.get().await?;
        let counts: Vec<(String, i64)> = infraction::table
            .filter(infraction::guild_id.eq(guild_id.to_string()))
            .filter(infraction::target_id.eq_any(ids.iter().map(UserId::to_string)))
            .filter(goes_on)
            .group_by(infraction::target_id)
            .select((infraction::target_id, count_star()))
            .load(&mut connection)
            .await?;

        let counts = counts.into_iter();

        Ok(counts
            .filter_map(|(id, count)| Some((id.parse().ok()?, count)))
            .collect())
    }

    /// Lets flows that listen to reports know about a new one.
    pub async fn report_filed(
        self: &Arc<Self>,
        guild_id: GuildId,
        report_id: i32,
        (channel_id, message_id): (ChannelId, MessageId),
        author_id: UserId,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let detection = &settings.data.detection;
        let hears =
            |flow: &Flow| flow.enabled && flow.listens_to(Source::Report, MESSAGE_REPORT.kind);
        let is_on = detection.enabled && detection.report_signals;
        if !is_on || !detection.flows.iter().any(hears) {
            return Ok(());
        }

        let subject = Subject {
            kind: SubjectKind::Message,
            id: message_id.to_string(),
            member_id: Some(author_id.to_string()),
        };
        let signal = NewSignal {
            channel_id: Some(channel_id.to_string()),
            // The TypeScript version sent a number here, which its own check then refused.
            evidence: json!({ "report_id": report_id.to_string() }),
            idempotency_key: Some(format!("report:{report_id}")),
            ..NewSignal::new(MESSAGE_REPORT.kind, subject, 1.0)
        };

        let observation = Observation {
            signals: vec![signal],
            ..Observation::default()
        };
        let producer = Producer::Own(Source::Report);
        self.submit_signals(&settings, &producer, &observation)
            .await?;

        Ok(())
    }

    /// Stops a report that a moderator disregarded from counting. One that Repaint closed itself
    /// still does, since nobody judged it.
    pub async fn report_disregarded(
        self: &Arc<Self>,
        guild_id: GuildId,
        report_id: i32,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let producer = Producer::Own(Source::Report);
        let key = format!("report:{report_id}");
        let changed = self.withdraw_signal(&settings, &producer, &key).await?;
        if !changed.is_empty() {
            let changes = Changes {
                changed: changed.into_iter().collect(),
                ..Changes::default()
            };
            self.settle_cases(guild_id, changes).await;
        }

        Ok(())
    }

    /// Opens a case for something a moderator flagged.
    pub async fn flag(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        flow_id: &str,
        moderator_id: UserId,
        member_id: UserId,
        message: Option<(ChannelId, MessageId)>,
        reason: Option<&str>,
    ) -> Result<FlagResult, Failure> {
        let (kind, id) = match message {
            Some((_, id)) => (SubjectKind::Message, id.to_string()),
            None => (SubjectKind::Member, member_id.to_string()),
        };
        let subject = Subject {
            kind,
            id,
            member_id: Some(member_id.to_string()),
        };
        let mut evidence = json!({ "moderator_id": moderator_id });
        if let Some(reason) = reason.filter(|reason| !reason.is_empty()) {
            evidence["reason"] = reason.into();
        }

        let signal = NewSignal {
            channel_id: message.map(|(channel_id, _)| channel_id.to_string()),
            evidence,
            ..NewSignal::new(MODERATOR_FLAG.kind, subject, 1.0)
        };
        let facts = self
            .gather_facts(settings, std::slice::from_ref(&signal), false)
            .await
            .pop()
            .flatten();
        let result = self.store_flag(settings, flow_id, signal, facts).await?;
        if let FlagResult::Flagged { cases, .. } = &result {
            drop(self.settle_cases(settings.id, changes(cases)));
        }

        Ok(result)
    }

    /// Moves a case to another flow for a moderator.
    pub async fn move_case(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        case_id: i32,
        flow_id: &str,
        moderator_id: UserId,
    ) -> Result<MoveResult, Failure> {
        let moved = self
            .store_move(settings, case_id, flow_id, moderator_id)
            .await?;
        if let MoveResult::Moved { cases, .. } = &moved {
            let changes = Changes {
                escalated: Default::default(),
                ..changes(cases)
            };
            drop(self.settle_cases(settings.id, changes));
        }

        Ok(moved)
    }

    /// Lists messages that weren't checked.
    pub async fn skip_messages(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        skipped: &[SkippedMessage],
    ) -> Result<(), Failure> {
        if self.store_skips(settings, skipped).await? {
            self.check_detection_storage_soon(settings);
        }
        Ok(())
    }

    fn check_detection_storage_soon(self: &Arc<Self>, settings: &Arc<GuildSettings>) {
        let app = Arc::clone(self);
        let settings = Arc::clone(settings);
        self.tasks.spawn(async move {
            if let Err(failure) = app.check_detection_storage(&settings).await {
                let operation = "Could not check detection storage.";
                app.report(&failure, operation, Place::server(settings.id));
            }
        });
    }

    /// Runs a server's cleanup rule if it's due, and notes whether its storage is full.
    async fn check_detection_storage(&self, settings: &Arc<GuildSettings>) -> Result<(), Failure> {
        let id = settings.id;
        let kind = StorageKind::Detection;
        let mut used = self.detection_usage(settings).await?;
        if let Some(plan) = self.cleanup_rules.plan(settings, kind, used) {
            used = self.clean_detection(settings, plan).await?;
            self.cleanup_rules.finish(id, kind, used, plan.target);
        }

        if (used as f64) < settings.storage_quota(kind) as f64 * CONTENT_ROOM {
            lock(&self.detecting.low).remove(&id);
        }

        if !settings.is_storage_full(kind, used) {
            lock(&self.detecting.full).remove(&id);
        } else if lock(&self.detecting.full).insert(id) {
            self.report_full_storage(id, kind);
        }

        Ok(())
    }

    /// Expires cases, deletes what servers don't keep any longer, and goes on with what waits.
    pub async fn maintain_detection(self: &Arc<Self>) -> Result<(), Failure> {
        let interrupted = SignedDuration::try_from(actions::INTERRUPTED_AFTER).unwrap_or_default();
        let interrupted = Timestamp::now() - interrupted;

        let mut connection = self.database.get().await?;
        let due = upkeep::find_due(&mut connection, interrupted).await?;
        let large = upkeep::find_large(&mut connection).await?;
        drop(connection);

        let full = lock(&self.detecting.full)
            .iter()
            .map(GuildId::to_string)
            .collect();
        let left = self.servers_with_departures().await?;
        for id in self.servers_here([due, large, full, left]) {
            let maintained = async {
                let settings = self.settings.guild(id).await?;
                self.expire_detection(&settings).await?;
                self.expire_departures(&settings).await?;
                self.fail_interrupted_actions(&settings, interrupted)
                    .await?;
                self.check_detection_storage(&settings).await
            };

            if let Err(failure) = maintained.await {
                let operation = "Could not maintain a guild's detection data.";
                self.report(&failure, operation, Place::server(id));
            }
        }

        if let Err(failure) = self.sweep_detection_days().await {
            let operation = "Could not sweep what's kept by the day.";
            self.report(&failure, operation, Place::default());
        }

        // This makes requests to Discord, which mustn't hold up the next run.
        let app = Arc::clone(self);
        self.tasks.spawn(async move {
            if let Err(failure) = app.maintain_cases().await {
                let operation = "Could not run waiting AI Auto Moderation work.";
                app.report(&failure, operation, Place::default());
            }
        });

        Ok(())
    }

    /// Picks the servers that Repaint is in.
    fn servers_here(&self, lists: impl IntoIterator<Item = Vec<String>>) -> Vec<GuildId> {
        let ids = upkeep::distinct(lists).into_iter();
        ids.filter_map(|id| id.parse().ok())
            .filter(|id| self.cache.guild(*id).is_some())
            .collect()
    }

    /// Deletes the names and daily totals that servers don't keep any longer, once a day.
    async fn sweep_detection_days(&self) -> Result<(), Failure> {
        let day = cases::utc_day(Timestamp::now());
        if *lock(&self.detecting.swept_day) == day {
            return Ok(());
        }

        let mut connection = self.database.get().await?;
        let servers = upkeep::find_daily(&mut connection).await?;
        drop(connection);

        for id in self.servers_here([servers]) {
            let swept = async {
                let settings = self.settings.guild(id).await?;
                self.expire_detection_days(&settings).await
            };
            if let Err(failure) = swept.await {
                let operation = "Could not sweep a guild's names and totals.";
                self.report(&failure, operation, Place::server(id));
            }
        }

        self.sweep_scan_budgets().await?;
        *lock(&self.detecting.swept_day) = day;

        Ok(())
    }
}
