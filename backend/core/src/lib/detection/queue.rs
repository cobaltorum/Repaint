//! The queue of what waits to be scanned. Each server scans at its own rate, and the riskiest
//! goes first.

use std::{
    collections::{HashMap, VecDeque},
    mem,
    sync::{Arc, Mutex},
};

use jiff::Timestamp;
use repaint_config::detection::{GateSensitivity, Subject, SubjectKind};
use repaint_database::tables::DetectionGapReason;
use repaint_responses::Object;

use super::{
    NewGap, SkippedMessage,
    scanner::{Moderation, Withheld},
    scanning::Scope,
};
use crate::lib::utils::{ChannelId, GuildId, MessageId, UserId, lock};

const MINUTE: i64 = 60_000;

/// Media a message or profile has.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaItem {
    pub url: String,
    /// `attachment`, `embed`, `sticker`, `emoji` or `profile`.
    pub source: &'static str,
    pub size: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub struct FoundMedia {
    pub items: Vec<MediaItem>,
    /// How much of it can't be read.
    pub unchecked: usize,
}

impl FoundMedia {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty() && self.unchecked == 0
    }
}

/// A profile's surfaces that are scanned together.
#[derive(Clone, Debug)]
pub struct Profile {
    pub surfaces: Vec<&'static str>,
    /// The hash of what was read.
    pub key: String,
    /// The hash of each value, to remember those that were withheld.
    pub values: Vec<String>,
    /// The most of the server's scans that profiles take, in percent.
    pub share: i64,
    pub reuses_images: bool,
}

/// What's scanned.
#[derive(Clone, Debug)]
pub enum Target {
    Message {
        id: MessageId,
        channel_id: ChannelId,
    },
    Profile(Profile),
}

/// What OpenAI said of a text, for everything else that's done with it.
#[derive(Debug, Default)]
pub struct Screening {
    pub withheld: Option<Withheld>,
    pub moderated: Option<Moderation>,
}

/// What changes while it waits.
#[derive(Debug, Default)]
pub struct Progress {
    pub media: FoundMedia,
    pub has_started: bool,
    /// Whether its turn with Jev is gone, so only OpenAI checks its images.
    pub is_late: bool,
    /// The day whose scans it took one of.
    pub spent_on: Option<String>,
}

/// Something that waits to be scanned.
#[derive(Debug)]
pub struct Job {
    pub guild_id: GuildId,
    pub target: Target,
    pub author_id: UserId,
    pub text: String,
    pub attachment_count: usize,
    pub observed_at: Timestamp,
    /// Kinds whose findings count again although the message was scanned before, and since when.
    pub renews: Option<(Vec<String>, i64)>,
    pub reply_to: Option<MessageId>,
    pub scope: Scope,
    /// What scan conditions read.
    pub values: Object,
    /// From 0 to 1.
    pub risk: f64,
    pub enqueued_at: i64,
    /// Whether it's scanned whatever OpenAI thinks of it.
    pub is_routed: bool,
    /// Why it was picked, as cases show it.
    pub read_for: Vec<&'static str>,
    pub backs_up_images: bool,
    /// Whether it only has media that arrived after its message was scanned.
    pub is_follow_up: bool,
    pub is_rescan: bool,
    /// Whether it can be scanned after all when its channel turns heated.
    pub may_be_rescanned: bool,
    /// The one custom signal a flow asked about.
    pub asked: Option<String>,
    pub screening: Arc<Mutex<Screening>>,
    pub progress: Mutex<Progress>,
}

impl Job {
    pub fn message_id(&self) -> Option<MessageId> {
        match self.target {
            Target::Message { id, .. } => Some(id),
            Target::Profile(_) => None,
        }
    }

    pub fn channel_id(&self) -> Option<ChannelId> {
        match self.target {
            Target::Message { channel_id, .. } => Some(channel_id),
            Target::Profile(_) => None,
        }
    }

    pub fn profile(&self) -> Option<&Profile> {
        match &self.target {
            Target::Message { .. } => None,
            Target::Profile(profile) => Some(profile),
        }
    }

    pub fn media(&self) -> FoundMedia {
        lock(&self.progress).media.clone()
    }

    pub fn withheld(&self) -> Option<Withheld> {
        lock(&self.screening).withheld
    }

    pub fn withhold(&self, why: Withheld) {
        lock(&self.screening).withheld = Some(why);
    }

    /// Adds media while it waits.
    ///
    /// # Returns
    ///
    /// The media, when it's already being scanned.
    pub fn add_media(&self, added: FoundMedia) -> Option<FoundMedia> {
        let mut progress = lock(&self.progress);
        if progress.has_started {
            return Some(added);
        }
        progress.media.items.extend(added.items);
        progress.media.unchecked += added.unchecked;
        None
    }

    /// Makes the same scan over, of other media.
    pub fn again(&self, media: FoundMedia) -> Self {
        Self {
            guild_id: self.guild_id,
            target: self.target.clone(),
            author_id: self.author_id,
            text: self.text.clone(),
            attachment_count: self.attachment_count,
            observed_at: self.observed_at,
            renews: self.renews.clone(),
            reply_to: self.reply_to,
            scope: self.scope.clone(),
            values: self.values.clone(),
            risk: self.risk,
            enqueued_at: self.enqueued_at,
            is_routed: self.is_routed,
            read_for: self.read_for.clone(),
            backs_up_images: self.backs_up_images,
            is_follow_up: self.is_follow_up,
            is_rescan: self.is_rescan,
            may_be_rescanned: self.may_be_rescanned,
            asked: self.asked.clone(),
            screening: Arc::clone(&self.screening),
            progress: Mutex::new(Progress {
                media,
                ..Progress::default()
            }),
        }
    }

    pub fn subject(&self) -> Subject {
        let (kind, id) = match &self.target {
            Target::Message { id, .. } => (SubjectKind::Message, id.to_string()),
            Target::Profile(_) => (SubjectKind::Member, self.author_id.to_string()),
        };
        Subject {
            kind,
            id,
            member_id: Some(self.author_id.to_string()),
        }
    }

    /// Describes something about it that wasn't checked.
    pub fn gap(&self, input: impl Into<String>, reason: DetectionGapReason) -> NewGap {
        let mut input = input.into();
        // A profile's pictures are named as that.
        if self.profile().is_some() && input == "message_media" {
            input = "account_images".to_owned();
        }
        NewGap {
            input,
            reason,
            subject: self.subject(),
            observed_at: Some(self.observed_at),
        }
    }
}

// Waiting in line.

/// The most that waits in each of a server's lines.
const QUEUE_CAPACITY: usize = 500;

/// Whether one goes before another.
fn is_before(one: &Job, other: &Job) -> bool {
    one.risk > other.risk || (one.risk == other.risk && one.enqueued_at < other.enqueued_at)
}

/// A line that the riskiest leaves first. When it's full, the least risky has to go.
#[derive(Default)]
struct RiskQueue(Vec<Arc<Job>>);

impl RiskQueue {
    /// # Returns
    ///
    /// What didn't fit.
    fn push(&mut self, job: Arc<Job>) -> Option<Arc<Job>> {
        if self.0.len() < QUEUE_CAPACITY {
            self.0.push(job);
            return None;
        }
        let last = self
            .0
            .iter_mut()
            .reduce(|last, job| match is_before(last, job) {
                true => job,
                false => last,
            });
        match last {
            Some(last) if is_before(&job, last) => Some(mem::replace(last, job)),
            _ => Some(job),
        }
    }

    fn first(&self) -> Option<usize> {
        let indexes = 0..self.0.len();
        indexes.reduce(
            |first, index| match is_before(&self.0[index], &self.0[first]) {
                true => index,
                false => first,
            },
        )
    }

    fn peek(&self) -> Option<&Arc<Job>> {
        self.first().map(|index| &self.0[index])
    }

    fn pop(&mut self) -> Option<Arc<Job>> {
        self.first().map(|index| self.0.swap_remove(index))
    }

    /// Takes out what waited too long.
    fn prune(&mut self, now: i64, max_wait: i64) -> Vec<Arc<Job>> {
        let is_over = |job: &mut Arc<Job>| now - job.enqueued_at > max_wait;
        self.0.extract_if(.., is_over).collect()
    }

    fn oldest(&self) -> Option<i64> {
        self.0.iter().map(|job| job.enqueued_at).min()
    }
}

/// How many scans a server may start, filled up over a minute.
struct TokenBucket {
    per_minute: f64,
    tokens: f64,
    refilled_at: i64,
}

impl TokenBucket {
    fn new(per_minute: i64, now: i64) -> Self {
        Self {
            per_minute: per_minute as f64,
            tokens: per_minute as f64,
            refilled_at: now,
        }
    }

    fn refill(&mut self, now: i64) {
        let passed = (now - self.refilled_at).max(0) as f64;
        let filled = self.tokens + passed * self.per_minute / MINUTE as f64;
        self.tokens = filled.min(self.per_minute);
        self.refilled_at = now;
    }

    fn set_rate(&mut self, per_minute: i64, now: i64) {
        self.refill(now);
        self.per_minute = per_minute as f64;
        self.tokens = self.tokens.min(self.per_minute);
    }

    fn is_ready(&mut self, now: i64) -> bool {
        self.refill(now);
        // Filling up in small steps can end just short of a whole one.
        self.tokens >= 1.0 - 1e-9
    }

    fn take(&mut self) {
        self.tokens = (self.tokens - 1.0).max(0.0);
    }

    fn refund(&mut self) {
        self.tokens = (self.tokens + 1.0).min(self.per_minute);
    }
}

// Letting OpenAI decide what's worth asking Jev, while too much waits.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateReason {
    RateLimited,
    QueueDepth,
    QueueWait,
}

impl GateReason {
    pub fn name(self) -> &'static str {
        match self {
            Self::RateLimited => "rate_limited",
            Self::QueueDepth => "queue_depth",
            Self::QueueWait => "queue_wait",
        }
    }
}

#[derive(Default)]
struct Gate {
    reason: Option<GateReason>,
    pressured_at: i64,
}

/// Whether a text is suspicious enough for Jev while there's too much to ask it about everything.
pub fn should_escalate(outcome: &Moderation, sensitivity: GateSensitivity) -> bool {
    let least = match sensitivity {
        GateSensitivity::Lenient => 0.5,
        GateSensitivity::Medium => 0.3,
        GateSensitivity::Strict => 0.15,
    };
    // Without an answer, nothing says the text is safe to skip.
    match outcome {
        Ok(found) => found.scores.values().any(|score| *score >= least),
        Err(_) => true,
    }
}

const REJECTIONS_TO_BREAK: u32 = 5;
const IMAGE_BREAK: i64 = 15 * MINUTE;

/// Stops sending Jev images for a while when it keeps refusing them.
#[derive(Debug, Default)]
pub struct ImageBreaker {
    open_until: i64,
    rejections: u32,
}

impl ImageBreaker {
    /// # Returns
    ///
    /// Whether none are sent from now on.
    pub fn rejected(&mut self, now: i64) -> bool {
        self.rejections += 1;
        if self.rejections < REJECTIONS_TO_BREAK {
            return false;
        }
        self.rejections = 0;
        self.open_until = now + IMAGE_BREAK;
        true
    }

    pub fn answered(&mut self) {
        self.rejections = 0;
    }

    pub fn allows_images(&self, now: i64) -> bool {
        now >= self.open_until
    }
}

// Starting scans.

/// How much about what wasn't scanned is written at once, and how long it waits for more.
const GAP_BATCH: usize = 100;
const GAP_DELAY: i64 = 5_000;

const LATE_CAPACITY: usize = 500;
const LATE_RUNNING: usize = 4;
const IDLE: i64 = 30 * MINUTE;

#[derive(Clone, Copy, Debug)]
pub struct QueueSettings {
    /// In milliseconds.
    pub max_wait: i64,
    pub gate_depth: usize,
    pub gate_cooldown: i64,
    pub max_running: usize,
}

/// How a server's queue is doing.
#[derive(Clone, Copy, Debug, Default)]
pub struct QueueStatus {
    pub waiting: usize,
    pub oldest_wait: Option<i64>,
    pub gate: Option<GateReason>,
    pub is_paused: bool,
}

struct ServerQueue {
    messages: RiskQueue,
    bucket: TokenBucket,
    profiles: RiskQueue,
    profile_bucket: TokenBucket,
    gate: Gate,
    gaps: Vec<NewGap>,
    skips: Vec<SkippedMessage>,
    /// When the oldest of those came.
    waiting_since: i64,
    used_at: i64,
    running: usize,
}

/// What came of a scan.
#[derive(Debug)]
pub enum Scanned {
    /// It was scanned, apart from these.
    Done(Vec<NewGap>),
    /// Nothing had to be asked about it.
    Unasked(Vec<NewGap>),
    Skipped(DetectionGapReason),
    /// Everyone has to wait this long before it's tried again.
    Retry(i64),
    /// Scanning was turned off while it waited.
    Off,
}

/// A scan that starts now.
pub struct Started {
    pub job: Arc<Job>,
    pub is_gated: bool,
}

/// What a server's log of what wasn't checked gets.
pub struct Unchecked {
    pub guild_id: GuildId,
    pub gaps: Vec<NewGap>,
    pub skips: Vec<SkippedMessage>,
}

pub struct ScanQueue {
    settings: QueueSettings,
    servers: HashMap<GuildId, ServerQueue>,
    /// Servers take turns, in this order.
    turns: VecDeque<GuildId>,
    running: usize,
    late: VecDeque<Arc<Job>>,
    late_running: usize,
    paused_until: i64,
    is_stopped: bool,
    /// What was given up on since it was last asked for.
    skipped: Vec<(Arc<Job>, DetectionGapReason)>,
}

impl ScanQueue {
    pub fn new(settings: QueueSettings) -> Self {
        Self {
            settings,
            servers: HashMap::new(),
            turns: VecDeque::new(),
            running: 0,
            late: VecDeque::new(),
            late_running: 0,
            paused_until: 0,
            is_stopped: false,
            skipped: Vec::new(),
        }
    }

    fn server(&mut self, guild_id: GuildId, per_minute: i64, now: i64) -> &mut ServerQueue {
        let turns = &mut self.turns;
        self.servers.entry(guild_id).or_insert_with(|| {
            turns.push_back(guild_id);
            ServerQueue {
                messages: RiskQueue::default(),
                bucket: TokenBucket::new(per_minute, now),
                profiles: RiskQueue::default(),
                profile_bucket: TokenBucket::new(1, now),
                gate: Gate::default(),
                gaps: Vec::new(),
                skips: Vec::new(),
                waiting_since: now,
                used_at: now,
                running: 0,
            }
        })
    }

    pub fn enqueue(&mut self, job: Arc<Job>, per_minute: i64, now: i64) {
        if self.is_stopped {
            return;
        }
        let server = self.server(job.guild_id, per_minute, now);
        server.bucket.set_rate(per_minute, now);
        server.used_at = now;
        let Some(profile) = job.profile() else {
            if let Some(job) = server.messages.push(job) {
                self.give_up(job, now);
            }
            return;
        };
        let share = profile.share as f64 / 100.0;
        let rate = (per_minute as f64 * share).floor() as i64;
        server.profile_bucket.set_rate(rate.max(1), now);
        let room = (QUEUE_CAPACITY as f64 * share).floor() as usize;
        let refused = match server.profiles.0.len() >= room {
            true => Some(job),
            false => server.profiles.push(job),
        };
        if let Some(job) = refused {
            self.skip(job, DetectionGapReason::OverBudget, per_minute, now);
        }
    }

    /// Notes that something isn't scanned.
    pub fn skip(&mut self, job: Arc<Job>, reason: DetectionGapReason, per_minute: i64, now: i64) {
        let server = self.server(job.guild_id, per_minute, now);
        server.used_at = now;
        if server.gaps.is_empty() && server.skips.is_empty() {
            server.waiting_since = now;
        }
        match job.target {
            // A question given up on is missing from its message, which may have been scanned.
            _ if job.asked.is_some() => {
                let asked = job.asked.as_deref().unwrap_or_default();
                server
                    .gaps
                    .push(job.gap(format!("custom_signal:{asked}"), reason));
            }
            Target::Message { id, channel_id } => server.skips.push(SkippedMessage {
                message_id: id,
                member_id: job.author_id,
                channel_id,
                reason,
            }),
            // A profile isn't a message, so it has no place in the lists of those not scanned.
            Target::Profile(_) => server.gaps.push(job.gap("account_text", reason)),
        }
        self.skipped.push((job, reason));
    }

    /// Has OpenAI alone check the images of what Jev has no time for, or else skips it.
    fn give_up(&mut self, job: Arc<Job>, now: i64) {
        let may_be_late = job.backs_up_images
            && !self.is_stopped
            && self.late.len() < LATE_CAPACITY
            && !lock(&job.progress).media.items.is_empty();
        if may_be_late {
            lock(&job.progress).is_late = true;
            self.late.push_back(job);
        } else {
            self.skip(job, DetectionGapReason::OverBudget, 1, now);
        }
    }

    fn prune(&mut self, guild_id: GuildId, now: i64) {
        let max_wait = self.settings.max_wait;
        let Some(server) = self.servers.get_mut(&guild_id) else {
            return;
        };
        let messages = server.messages.prune(now, max_wait);
        let profiles = server.profiles.prune(now, max_wait);
        for job in messages {
            self.give_up(job, now);
        }
        for job in profiles {
            self.skip(job, DetectionGapReason::OverBudget, 1, now);
        }
    }

    /// Gives up on what waited too long, and forgets servers that scan nothing.
    pub fn sweep(&mut self, now: i64) {
        for guild_id in Vec::from_iter(self.turns.iter().copied()) {
            self.prune(guild_id, now);
        }
        self.servers.retain(|_, server| {
            !server.messages.0.is_empty()
                || !server.profiles.0.is_empty()
                || !server.gaps.is_empty()
                || !server.skips.is_empty()
                || server.running > 0
                || now - server.used_at < IDLE
        });
        let servers = &self.servers;
        self.turns.retain(|guild_id| servers.contains_key(guild_id));
    }

    /// Takes what wasn't checked, once there's enough of it or it waited a while.
    pub fn take_unchecked(&mut self, now: i64) -> Vec<Unchecked> {
        let mut taken = Vec::new();
        for (guild_id, server) in &mut self.servers {
            let count = server.gaps.len() + server.skips.len();
            let is_due =
                self.is_stopped || count >= GAP_BATCH || now - server.waiting_since >= GAP_DELAY;
            if count == 0 || !is_due {
                continue;
            }
            taken.push(Unchecked {
                guild_id: *guild_id,
                gaps: mem::take(&mut server.gaps),
                skips: mem::take(&mut server.skips),
            });
        }
        taken
    }

    pub fn take_skipped(&mut self) -> Vec<(Arc<Job>, DetectionGapReason)> {
        mem::take(&mut self.skipped)
    }

    /// Starts as many scans as there's room for.
    pub fn start(&mut self, now: i64) -> Vec<Started> {
        let mut started = Vec::new();
        while !self.is_stopped && self.late_running < LATE_RUNNING {
            let Some(job) = self.late.pop_front() else {
                break;
            };
            self.late_running += 1;
            self.server(job.guild_id, 1, now).running += 1;
            let is_gated = false;
            started.push(Started { job, is_gated });
        }
        while !self.is_stopped
            && self.running < self.settings.max_running
            && now >= self.paused_until
        {
            let servers = &mut self.servers;
            let ready = self.turns.iter().position(|guild_id| {
                servers
                    .get_mut(guild_id)
                    .is_some_and(|server| server.is_ready(now))
            });
            let Some(guild_id) = ready.and_then(|index| self.turns.remove(index)) else {
                break;
            };
            // To the back of the line, whether or not anything is left to scan.
            self.turns.push_back(guild_id);
            self.update_gate(guild_id, now);
            self.prune(guild_id, now);
            let Some(server) = self.servers.get_mut(&guild_id) else {
                continue;
            };
            let Some(job) = server.next(now) else {
                continue;
            };
            server.running += 1;
            let is_gated = server.gate.reason.is_some();
            self.running += 1;
            started.push(Started { job, is_gated });
        }
        started
    }

    fn update_gate(&mut self, guild_id: GuildId, now: i64) {
        let is_limited = now < self.paused_until;
        let settings = self.settings;
        let Some(server) = self.servers.get_mut(&guild_id) else {
            return;
        };
        let wait = server.messages.oldest().map_or(0, |oldest| now - oldest);
        let reason = if is_limited {
            Some(GateReason::RateLimited)
        } else if server.messages.0.len() >= settings.gate_depth {
            Some(GateReason::QueueDepth)
        } else if wait >= settings.max_wait / 2 {
            Some(GateReason::QueueWait)
        } else {
            None
        };
        let gate = &mut server.gate;
        if reason.is_some() {
            gate.reason = reason;
            gate.pressured_at = now;
        } else if now - gate.pressured_at >= settings.gate_cooldown {
            gate.reason = None;
        }
    }

    /// Notes what came of a scan.
    pub fn finish(&mut self, job: Arc<Job>, scanned: Scanned, now: i64) {
        let is_late = lock(&job.progress).is_late;
        match is_late {
            true => self.late_running = self.late_running.saturating_sub(1),
            false => self.running = self.running.saturating_sub(1),
        }
        let server = self.server(job.guild_id, 1, now);
        server.running = server.running.saturating_sub(1);
        // When Jev wasn't asked, the server keeps its turn.
        if !is_late && !matches!(scanned, Scanned::Done(_)) {
            server.bucket.refund();
        }
        match scanned {
            Scanned::Done(gaps) | Scanned::Unasked(gaps) => {
                if server.gaps.is_empty() && server.skips.is_empty() {
                    server.waiting_since = now;
                }
                server.gaps.extend(gaps);
            }
            Scanned::Skipped(reason) => self.skip(job, reason, 1, now),
            Scanned::Retry(_) if is_late => {
                self.skip(job, DetectionGapReason::OverBudget, 1, now);
            }
            Scanned::Retry(after) => {
                self.paused_until = self.paused_until.max(now + after);
                let guild_id = job.guild_id;
                if self.is_stopped {
                    self.skip(job, DetectionGapReason::Unavailable, 1, now);
                } else if job.profile().is_some() {
                    if let Some(job) = self.server(guild_id, 1, now).profiles.push(job) {
                        self.skip(job, DetectionGapReason::OverBudget, 1, now);
                    }
                } else if let Some(job) = self.server(guild_id, 1, now).messages.push(job) {
                    self.give_up(job, now);
                }
                self.update_gate(guild_id, now);
            }
            Scanned::Off => {}
        }
    }

    /// Takes nothing more, and gives up on all that waits.
    pub fn stop(&mut self, now: i64) {
        self.is_stopped = true;
        let mut waiting = Vec::from(mem::take(&mut self.late));
        for server in self.servers.values_mut() {
            waiting.append(&mut server.messages.0);
            waiting.append(&mut server.profiles.0);
        }
        for job in waiting {
            self.skip(job, DetectionGapReason::Unavailable, 1, now);
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.is_stopped
    }

    /// Gets the servers where OpenAI currently decides what Jev is asked about.
    pub fn gated(&self) -> Vec<GuildId> {
        let servers = self.servers.iter();
        servers
            .filter(|(_, server)| server.gate.reason.is_some())
            .map(|(guild_id, _)| *guild_id)
            .collect()
    }

    pub fn status(&self, guild_id: GuildId, now: i64) -> QueueStatus {
        let is_paused = now < self.paused_until;
        let Some(server) = self.servers.get(&guild_id) else {
            return QueueStatus {
                is_paused,
                ..QueueStatus::default()
            };
        };
        QueueStatus {
            waiting: server.messages.0.len() + server.profiles.0.len(),
            oldest_wait: server.messages.oldest().map(|oldest| now - oldest),
            gate: server.gate.reason,
            is_paused,
        }
    }
}

impl ServerQueue {
    fn is_ready(&mut self, now: i64) -> bool {
        self.bucket.is_ready(now)
            && (!self.messages.0.is_empty()
                || (!self.profiles.0.is_empty() && self.profile_bucket.is_ready(now)))
    }

    /// Takes whatever is riskiest, as far as profiles have a turn.
    fn next(&mut self, now: i64) -> Option<Arc<Job>> {
        let profile = self.profiles.peek();
        let profile = profile.filter(|_| self.profile_bucket.is_ready(now));
        let is_profile_first = profile.is_some_and(|profile| {
            let message = self.messages.peek();
            message.is_none_or(|message| is_before(profile, message))
        });
        let job = match is_profile_first {
            true => {
                self.profile_bucket.take();
                self.profiles.pop()
            }
            false => self.messages.pop(),
        }?;
        self.bucket.take();
        self.used_at = now;
        Some(job)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    const SERVER: GuildId = GuildId::new(1);

    pub fn job(id: u64, risk: f64, enqueued_at: i64) -> Job {
        Job {
            guild_id: SERVER,
            target: Target::Message {
                id: MessageId::new(id),
                channel_id: ChannelId::new(1),
            },
            author_id: UserId::new(1),
            text: "hello".to_owned(),
            attachment_count: 0,
            observed_at: Timestamp::UNIX_EPOCH,
            renews: None,
            reply_to: None,
            scope: Scope {
                channel_ids: vec![ChannelId::new(1)],
                is_chain_broken: false,
                role_ids: Some(Vec::new()),
            },
            values: Object::new(),
            risk,
            enqueued_at,
            is_routed: false,
            read_for: Vec::new(),
            backs_up_images: false,
            is_follow_up: false,
            is_rescan: false,
            may_be_rescanned: false,
            asked: None,
            screening: Arc::default(),
            progress: Mutex::default(),
        }
    }

    fn queue() -> ScanQueue {
        ScanQueue::new(QueueSettings {
            max_wait: 120_000,
            gate_depth: 3,
            gate_cooldown: 120_000,
            max_running: 2,
        })
    }

    fn ids(started: &[Started]) -> Vec<u64> {
        let ids = started
            .iter()
            .filter_map(|started| started.job.message_id());
        ids.map(|id| id.get()).collect()
    }

    #[test]
    fn scans_the_riskiest_first() {
        let mut queue = queue();
        for (id, risk) in [(1, 0.2), (2, 0.9), (3, 0.2), (4, 0.5)] {
            queue.enqueue(Arc::new(job(id, risk, id as i64)), 60, 10);
        }
        let started = queue.start(10);
        assert_eq!(ids(&started), [2, 4]);
        // Four were waiting, and then three.
        assert!(started.iter().all(|started| started.is_gated));
        for started in started {
            queue.finish(started.job, Scanned::Done(Vec::new()), 20);
        }
        assert_eq!(ids(&queue.start(20)), [1, 3]);
    }

    #[test]
    fn keeps_to_a_server_s_rate() {
        let mut queue = queue();
        for id in 1..=3 {
            queue.enqueue(Arc::new(job(id, 0.2, 0)), 1, 0);
        }
        let first = queue.start(0).remove(0);
        assert!(queue.start(0).is_empty());
        // Nothing had to be asked, so it has another turn.
        queue.finish(first.job, Scanned::Unasked(Vec::new()), 0);
        let second = queue.start(0).remove(0);
        queue.finish(second.job, Scanned::Done(Vec::new()), 0);
        assert!(queue.start(30_000).is_empty());
        assert_eq!(queue.start(60_000).len(), 1);
    }

    #[test]
    fn gives_up_on_what_waits_too_long() {
        let mut queue = queue();
        let started = {
            queue.enqueue(Arc::new(job(1, 0.2, 0)), 1, 0);
            queue.start(0).remove(0)
        };
        queue.finish(started.job, Scanned::Retry(200_000), 0);
        assert!(queue.start(100_000).is_empty());
        queue.sweep(120_001);
        let skipped = queue.take_skipped();
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0].1, DetectionGapReason::OverBudget);
        assert!(queue.take_unchecked(120_002).is_empty());
        assert_eq!(queue.take_unchecked(125_001)[0].skips.len(), 1);
    }
}
