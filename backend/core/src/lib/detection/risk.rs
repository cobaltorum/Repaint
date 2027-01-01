//! Checks that need no AI: floods of mentions, channels that get far busier or more hostile than
//! usual, and new members who post the same. Also posts about peaks while they last.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use jiff::Timestamp;
use repaint_config::{
    detection::{RiskAnalysis, RiskCheck, Source, Subject, SubjectKind},
    tiers::Limit,
};
use repaint_responses::{Object, Rendered};
use serde_json::{Value, json};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use super::{
    NewSignal, Observation, Producer, SignalResult,
    alerts::{mentioning, mentions},
    scanning::{Scope, Verdict},
};
use crate::{
    app::App,
    lib::{
        discord::Webhook,
        handling::{Failure, IncomingMessage, Place},
        settings::GuildSettings,
        utils::{Bounded, ChannelId, GuildId, Lines, MessageId, UserId, cut, lock},
        variables::{object, time},
    },
};

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;

/// How long a channel's usual traffic is remembered without a message.
const IDLE: i64 = 30 * MINUTE;

/// The most channels that anything is remembered of.
const MAX_CHANNELS: usize = 50_000;

/// How finely the last minute's messages are counted.
const SLOT: i64 = 10 * SECOND;

/// How much each minute moves what's usual.
const SMOOTHING: f64 = 0.2;

/// How many minutes a channel is watched before it can be busier than usual.
const LEARNING_MINUTES: u32 = 5;

const MAX_FLAGS: usize = 1_000;

/// The most messages a new one is compared with, and how far back.
const MAX_COMPARED: usize = 50;
const COMPARED_FOR: i64 = MINUTE;

const COMPARED_LENGTH: usize = 200;
const SHORTEST_COMPARED: usize = 10;

/// How many characters nearly the same messages can differ by.
const MAX_EDITS: usize = 3;

/// How far back a channel's mood goes.
const MOOD: i64 = HOUR;

/// What the checks remember.
pub struct Watching {
    channels: Mutex<Bounded<ChannelId, Channel>>,
    peaks: Mutex<HashMap<GuildId, HashMap<PeakId, Peak>>>,
    posts: Mutex<Bounded<(GuildId, PeakId), Post>>,
    posting: Lines<(GuildId, PeakId)>,
}

impl Default for Watching {
    fn default() -> Self {
        Self {
            channels: Mutex::new(Bounded::new(MAX_CHANNELS)),
            peaks: Mutex::default(),
            posts: Mutex::new(Bounded::new(MAX_POSTS)),
            posting: Lines::default(),
        }
    }
}

/// What's remembered of a channel.
#[derive(Default)]
struct Channel {
    traffic: Traffic,
    /// When signals about its messages came in.
    flags: VecDeque<i64>,
    /// What new members wrote in the last minute.
    compared: VecDeque<Compared>,
    /// How hostile OpenAI found some of its messages, and when.
    scores: VecDeque<(f64, i64)>,
}

impl Channel {
    /// Forgets what's too old to count.
    ///
    /// # Returns
    ///
    /// Whether anything is left.
    fn forget_old(&mut self, now: i64) -> bool {
        self.compared.retain(|entry| entry.at > now - COMPARED_FOR);
        self.flags.retain(|at| *at > now - HOUR);
        self.scores.retain(|(_, at)| *at > now - MOOD);
        let is_quiet = now - self.traffic.used_at > IDLE;
        !is_quiet || !self.compared.is_empty() || !self.flags.is_empty() || !self.scores.is_empty()
    }
}

/// Which of a check's pauses a time is in. Within one, it tells of a subject once.
pub fn risk_key(
    check: RiskCheck,
    subject: impl std::fmt::Display,
    settings: &RiskAnalysis,
    now: i64,
) -> String {
    let pause = now.div_euclid(settings.cooldown_minutes * MINUTE);
    format!("risk:{}:{subject}:{pause}", check.name())
}

fn channel_signal(
    check: RiskCheck,
    channel_id: ChannelId,
    settings: &RiskAnalysis,
    now: i64,
    evidence: Value,
) -> NewSignal {
    let subject = Subject {
        kind: SubjectKind::Channel,
        id: channel_id.to_string(),
        member_id: None,
    };
    NewSignal {
        channel_id: Some(channel_id.to_string()),
        evidence,
        idempotency_key: Some(risk_key(check, channel_id, settings, now)),
        ..NewSignal::new(check.kind(), subject, 1.0)
    }
}

pub fn member_subject(id: UserId) -> Subject {
    Subject {
        kind: SubjectKind::Member,
        id: id.to_string(),
        member_id: Some(id.to_string()),
    }
}

// What each check goes by.

/// How many messages a channel gets.
struct Traffic {
    used_at: i64,
    /// The last minute's messages, in parts.
    slots: VecDeque<(i64, u32)>,
    minute: i64,
    count: u32,
    usual: f64,
    /// For how many minutes it was watched.
    minutes: u32,
}

impl Default for Traffic {
    fn default() -> Self {
        Self {
            used_at: 0,
            slots: VecDeque::new(),
            minute: 0,
            count: 0,
            usual: 0.0,
            minutes: 0,
        }
    }
}

impl Traffic {
    /// Counts a message.
    ///
    /// # Returns
    ///
    /// The last minute's messages and the usual number, when there are far more than that.
    fn message(&mut self, settings: &RiskAnalysis, now: i64) -> Option<(u32, f64)> {
        let minute = now.div_euclid(MINUTE);
        if now - self.used_at > IDLE {
            *self = Self {
                minute,
                ..Self::default()
            };
        }

        self.used_at = now;

        while self.minute < minute {
            let count = f64::from(self.count);
            self.usual = match self.minutes {
                0 => count,
                _ => self.usual * (1.0 - SMOOTHING) + count * SMOOTHING,
            };
            self.minutes += 1;
            self.minute += 1;
            self.count = 0;
        }

        self.count += 1;

        let slot = now.div_euclid(SLOT);
        self.slots
            .retain(|(number, _)| *number > slot - MINUTE / SLOT);

        match self.slots.back_mut() {
            Some((number, count)) if *number == slot => *count += 1,
            _ => self.slots.push_back((slot, 1)),
        }

        let lately = self.slots.iter().map(|(_, count)| count).sum();
        let check = &settings.channel_spike;
        let needed = (self.usual * check.times_usual as f64)
            .ceil()
            .max(check.messages_per_minute as f64);

        (self.minutes >= LEARNING_MINUTES && f64::from(lately) >= needed)
            .then_some((lately, self.usual))
    }
}

/// A message by a new member.
struct Compared {
    author_id: UserId,
    text: Vec<u16>,
    at: i64,
}

/// Whether two texts are the same but for a few characters.
pub fn is_near_identical(first: &[u16], second: &[u16]) -> bool {
    if first == second {
        return true;
    }
    if first.len().abs_diff(second.len()) > MAX_EDITS {
        return false;
    }

    // The distance between them, as far as it can still be small enough.
    let beyond = MAX_EDITS + 1;
    let mut before: Vec<usize> = (0..=second.len()).map(|index| index.min(beyond)).collect();
    for row in 1..=first.len() {
        let mut current = vec![beyond; second.len() + 1];
        if row <= MAX_EDITS {
            current[0] = row;
        }

        let mut least = beyond;
        for column in row.saturating_sub(MAX_EDITS).max(1)..=(row + MAX_EDITS).min(second.len()) {
            let changed = usize::from(first[row - 1] != second[column - 1]);
            let value = (before[column - 1] + changed)
                .min(before[column] + 1)
                .min(current[column - 1] + 1)
                .min(beyond);
            current[column] = value;
            least = least.min(value);
        }

        if least > MAX_EDITS && row > MAX_EDITS {
            return false;
        }

        before = current;
    }

    before[second.len()] <= MAX_EDITS
}

/// Whether it's a letter or number. Marks and symbols made of letters aren't.
pub fn is_word(character: char) -> bool {
    let is_symbol = ('\u{1f130}'..='\u{1f189}').contains(&character);
    (character.is_alphabetic() && !is_combining_mark(character) && !is_symbol)
        || character.is_numeric()
}

/// Gets a message's letters and numbers, as messages are compared.
pub fn compared_text(text: &str) -> Vec<u16> {
    let text: String = cut(text, COMPARED_LENGTH * 2)
        .nfkc()
        .collect::<String>()
        .to_lowercase();
    let text: String = text
        .chars()
        .filter(|character| is_word(*character))
        .collect();
    text.encode_utf16().take(COMPARED_LENGTH).collect()
}

/// Whether a message is long enough to tell that it was copied.
pub fn is_comparable(text: &[u16]) -> bool {
    text.len() >= SHORTEST_COMPARED
}

fn mention_signal(
    message: &IncomingMessage,
    settings: &RiskAnalysis,
    now: i64,
) -> Option<NewSignal> {
    let check = &settings.mass_mention;
    let mentions = message.own_mention_count() as i64;
    if !check.enabled || (!message.mention_everyone && mentions < check.mentions) {
        return None;
    }

    let author_id = message.author.id;
    let counted = if message.mention_everyone {
        mentions.max(check.mentions)
    } else {
        mentions
    };
    let subject = Subject {
        kind: SubjectKind::Message,
        id: message.id.to_string(),
        member_id: Some(author_id.to_string()),
    };
    let kind = RiskCheck::MassMention;

    Some(NewSignal {
        channel_id: Some(message.channel_id.to_string()),
        evidence: json!({ "mentions": counted }),
        // One for the member in each pause, however many such messages they send.
        idempotency_key: Some(risk_key(kind, author_id, settings, now)),
        ..NewSignal::new(kind.kind(), subject, 1.0)
    })
}

/// Tells of everyone who just posted nearly the same as a new member.
fn copied_signals(
    compared: &mut VecDeque<Compared>,
    message: &IncomingMessage,
    settings: &RiskAnalysis,
    now: i64,
) -> Vec<NewSignal> {
    let check = &settings.copy_paste;
    let joined_at = message
        .member
        .as_ref()
        .and_then(|member| member.joined_at)
        .map(|at| time(at).as_millisecond());
    if !check.enabled || joined_at.is_none_or(|at| now - at > check.joined_within_hours * HOUR) {
        return Vec::new();
    }

    let text = compared_text(&message.content);
    if !is_comparable(&text) {
        return Vec::new();
    }

    compared.retain(|entry| entry.at > now - COMPARED_FOR);
    let mut authors = vec![message.author.id];
    for entry in compared.iter() {
        if !authors.contains(&entry.author_id) && is_near_identical(&text, &entry.text) {
            authors.push(entry.author_id);
        }
    }

    compared.push_back(Compared {
        author_id: message.author.id,
        text,
        at: now,
    });

    if compared.len() > MAX_COMPARED {
        compared.pop_front();
    }

    if (authors.len() as i64) < check.members {
        return Vec::new();
    }

    let kind = RiskCheck::CopyPaste;
    let signals = authors.iter().map(|id| {
        let others = authors.iter().filter(|other| *other != id).take(10);
        NewSignal {
            evidence: json!({ "members": authors.len() }),
            related: others
                .map(|other| (SubjectKind::Member, other.to_string()))
                .collect(),
            idempotency_key: Some(risk_key(kind, id, settings, now)),
            ..NewSignal::new(kind.kind(), member_subject(*id), 1.0)
        }
    });

    signals.collect()
}

impl App {
    pub fn hears_risk(&self, settings: &GuildSettings, check: RiskCheck) -> bool {
        let limit = settings.limit(Limit::DetectionFlows) as usize;
        settings.data.detection.hears(check, limit)
    }

    /// Runs something that nothing waits for, and reports its failure.
    pub fn in_background(
        self: &Arc<Self>,
        guild_id: GuildId,
        operation: &'static str,
        work: impl Future<Output = Result<(), Failure>> + Send + 'static,
    ) {
        let app = Arc::clone(self);
        self.tasks.spawn(async move {
            if let Err(failure) = work.await {
                app.report(&failure, operation, Place::server(guild_id));
            }
        });
    }

    /// Takes what checks found. A peak is one whether or not a flow listens for it.
    pub async fn send_risks(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        mut found: Vec<NewSignal>,
    ) -> Result<(), Failure> {
        for signal in &found {
            self.sight_signal(settings, signal);
        }

        found.retain(|signal| {
            let check = RiskCheck::from_kind(&signal.kind);
            check.is_some_and(|check| self.hears_risk(settings, check))
                && !signal.idempotency_key.as_ref().is_some_and(|key| {
                    let key = (settings.id, key.clone());
                    self.detecting.sent_risks.has(&key)
                })
        });
        if found.is_empty() {
            return Ok(());
        }

        let observation = Observation {
            signals: found,
            ..Observation::default()
        };
        let producer = Producer::Own(Source::Risk);
        let done = self
            .submit_signals(settings, &producer, &observation)
            .await?;
        let pause = settings.data.detection.risk_analysis.cooldown_minutes * MINUTE;
        for (signal, result) in observation.signals.into_iter().zip(&done.signals) {
            let is_known = result.is_stored() || matches!(result, SignalResult::Duplicate(_));
            if let Some(key) = signal.idempotency_key.filter(|_| is_known) {
                let pause = Duration::from_millis(pause.unsigned_abs());
                self.detecting.sent_risks.claim((settings.id, key), pause);
            }
        }

        Ok(())
    }

    fn send_risks_soon(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        operation: &'static str,
        found: Vec<NewSignal>,
    ) {
        if found.is_empty() {
            return;
        }
        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        self.in_background(settings.id, operation, async move {
            app.send_risks(&own, found).await
        });
    }

    /// Checks a message for risk.
    pub fn check_message_risk(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
        scope: &Scope,
    ) {
        let detection = &settings.data.detection;
        let risks = &detection.risk_analysis;

        // These count while they're on: a channel spike is a peak whether or not a flow listens.
        let is_on =
            risks.mass_mention.enabled || risks.channel_spike.enabled || risks.copy_paste.enabled;
        if !detection.enabled
            || !is_on
            || message.author.bot
            || message.webhook_id.is_some()
            || scope.verdict(&detection.content_analysis) != Verdict::Scanned
        {
            return;
        }

        let now = Timestamp::now().as_millisecond();
        let mut found: Vec<_> = mention_signal(message, risks, now).into_iter().collect();
        {
            let mut channels = lock(&self.detecting.watching.channels);
            let channel = channels.entry(message.channel_id, Channel::default);
            let spike = risks
                .channel_spike
                .enabled
                .then(|| channel.traffic.message(risks, now))
                .flatten();
            if let Some((messages, usual)) = spike {
                let evidence = json!({ "messages": messages, "usual": usual.round() as i64 });
                let check = RiskCheck::ChannelSpike;
                found.push(channel_signal(
                    check,
                    message.channel_id,
                    risks,
                    now,
                    evidence,
                ));
            }

            found.extend(copied_signals(&mut channel.compared, message, risks, now));
        }

        self.send_risks_soon(settings, "Check a message for risk.", found);
    }

    /// Counts signals about a channel's messages.
    pub fn content_flagged(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        channel_ids: &[ChannelId],
    ) {
        let detection = &settings.data.detection;
        let risks = &detection.risk_analysis;
        let check = &detection.risk_analysis.flag_surge;
        if !detection.enabled || !check.enabled {
            return;
        }

        let now = Timestamp::now().as_millisecond();
        let mut found = Vec::new();
        for id in channel_ids {
            let mut channels = lock(&self.detecting.watching.channels);
            let flags = &mut channels.entry(*id, Channel::default).flags;
            flags.retain(|at| *at > now - check.within_minutes * MINUTE);
            flags.push_back(now);

            if flags.len() > MAX_FLAGS {
                flags.pop_front();
            }

            if flags.len() as i64 >= check.signals {
                let evidence = json!({ "signals": flags.len(), "minutes": check.within_minutes });
                let kind = RiskCheck::FlagSurge;
                found.push(channel_signal(kind, *id, risks, now, evidence));
            }
        }

        self.send_risks_soon(settings, "Count flags in a channel.", found);
    }

    /// Adds how hostile a message was to its channel's mood.
    pub fn mood_sampled(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        channel_id: ChannelId,
        score: f64,
    ) {
        let detection = &settings.data.detection;
        let risks = &detection.risk_analysis;
        let check = &risks.hostile_channel;
        if !detection.enabled || !check.enabled {
            return;
        }

        let now = Timestamp::now().as_millisecond();
        let mean = {
            let mut channels = lock(&self.detecting.watching.channels);
            let scores = &mut channels.entry(channel_id, Channel::default).scores;
            scores.retain(|(_, at)| *at > now - MOOD);
            scores.push_back((score, now));

            while scores.len() as i64 > check.messages {
                scores.pop_front();
            }

            if (scores.len() as i64) < check.messages {
                return;
            }

            scores.iter().map(|(score, _)| score).sum::<f64>() / check.messages as f64
        };

        if mean >= check.mean_score {
            let percent = (mean * 100.0).round() as i64;
            let evidence = json!({ "mean_percent": percent, "messages": check.messages });
            let kind = RiskCheck::HostileChannel;
            let signal = channel_signal(kind, channel_id, risks, now, evidence);
            self.send_risks_soon(settings, "Judge a channel's mood.", vec![signal]);
        }
    }

    /// Tells of a member that another feature caught.
    pub fn member_caught(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        check: RiskCheck,
        id: UserId,
        evidence: Value,
    ) {
        if !self.hears_risk(settings, check) {
            return;
        }

        let risks = &settings.data.detection.risk_analysis;
        let now = Timestamp::now().as_millisecond();
        let signal = NewSignal {
            evidence,
            idempotency_key: Some(risk_key(check, id, risks, now)),
            ..NewSignal::new(check.kind(), member_subject(id), 1.0)
        };
        let operation = "Send a moderation catch as a risk signal.";
        self.send_risks_soon(settings, operation, vec![signal]);
    }
}

// Peaks: what's going on right now, until it has been calm for a while.

/// How long nothing must be seen of a peak for it to end.
const CALM: i64 = 2 * MINUTE;

/// The most peaks a server can have at once.
const MAX_PEAKS: usize = 100;

/// The most posts that are remembered.
const MAX_POSTS: usize = 10_000;

const POST_PEAK: &str = "Post an active peak.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PeakKind {
    ChannelSpike,
    FlagSurge,
    JoinWave,
    /// Scanning is behind, so OpenAI goes first.
    Gate,
    /// Messages go unchecked.
    Degraded,
}

type PeakId = (PeakKind, Option<ChannelId>);

#[derive(Clone, Copy, Debug)]
pub struct Peak {
    pub kind: PeakKind,
    pub channel_id: Option<ChannelId>,
    pub started_at: i64,
    pub highest: i64,
    seen_at: i64,
}

/// What was posted about a peak.
struct Post {
    started_at: i64,
    url: String,
    message_id: Option<MessageId>,
}

impl Peak {
    fn id(&self) -> PeakId {
        (self.kind, self.channel_id)
    }

    /// Describes it, with its channel's name or mention.
    pub fn describe(&self, channel: Option<&str>) -> String {
        let channel = channel.unwrap_or("A channel");
        let highest = self.highest;
        match self.kind {
            PeakKind::ChannelSpike => {
                format!("{channel} is far busier than usual, up to {highest} messages a minute.")
            }
            PeakKind::FlagSurge => format!("{channel} is drawing many flags, up to {highest}."),
            PeakKind::JoinWave => format!("Many members are joining, up to {highest} at once."),
            PeakKind::Gate => {
                "Scanning is behind, so OpenAI checks text before Jev reads it.".to_owned()
            }
            PeakKind::Degraded => "Messages are going unchecked.".to_owned(),
        }
    }

    fn variables(&self, roles: &[String]) -> Object {
        let channel = self.channel_id.map(|id| format!("<#{id}>"));
        let minutes = (self.seen_at - self.started_at + MINUTE / 2) / MINUTE;
        object!({
            "detection_peak": self.describe(channel.as_deref()),
            "detection_peak_started_timestamp": self.started_at / SECOND,
            "detection_peak_minutes": minutes.max(1),
            "detection_mentions": mentions(roles),
        })
    }
}

impl App {
    fn sight_signal(self: &Arc<Self>, settings: &Arc<GuildSettings>, signal: &NewSignal) {
        let (kind, field) = match RiskCheck::from_kind(&signal.kind) {
            Some(RiskCheck::ChannelSpike) => (PeakKind::ChannelSpike, "messages"),
            Some(RiskCheck::FlagSurge) => (PeakKind::FlagSurge, "signals"),
            Some(RiskCheck::JoinWave) => (PeakKind::JoinWave, "joins"),
            _ => return,
        };

        let channel_id = signal.channel_id.as_ref().and_then(|id| id.parse().ok());
        let value = signal.evidence[field].as_i64().unwrap_or_default();
        self.sight_peak(settings.id, kind, channel_id, value);
    }

    /// Notes that a peak is going on, and posts about it when it just started.
    pub fn sight_peak(
        self: &Arc<Self>,
        guild_id: GuildId,
        kind: PeakKind,
        channel_id: Option<ChannelId>,
        value: i64,
    ) {
        let now = Timestamp::now().as_millisecond();
        let started = {
            let mut peaks = lock(&self.detecting.watching.peaks);
            let peaks = peaks.entry(guild_id).or_default();
            let id = (kind, channel_id);
            let known = peaks.get_mut(&id);
            if known.is_none() && peaks.len() >= MAX_PEAKS {
                return;
            }

            match peaks.get_mut(&id) {
                Some(peak) if now - peak.seen_at < CALM => {
                    peak.highest = peak.highest.max(value);
                    peak.seen_at = now;
                    return;
                }
                _ => {
                    let peak = Peak {
                        kind,
                        channel_id,
                        started_at: now,
                        highest: value,
                        seen_at: now,
                    };

                    peaks.insert(id, peak);
                    peak
                }
            }
        };

        self.tell_of_peak(guild_id, started, true);
    }

    /// Gets a server's peaks, oldest first.
    pub fn active_peaks(&self, guild_id: GuildId) -> Vec<Peak> {
        let now = Timestamp::now().as_millisecond();
        let peaks = lock(&self.detecting.watching.peaks);
        let mut peaks: Vec<_> = peaks
            .get(&guild_id)
            .into_iter()
            .flat_map(HashMap::values)
            .filter(|peak| now - peak.seen_at < CALM)
            .copied()
            .collect();

        peaks.sort_by_key(|peak| peak.started_at);

        peaks
    }

    /// Whether a server has a kind of peak.
    pub fn has_peak(&self, guild_id: GuildId, kind: PeakKind) -> bool {
        let now = Timestamp::now().as_millisecond();
        let peaks = lock(&self.detecting.watching.peaks);
        peaks.get(&guild_id).is_some_and(|peaks| {
            let mut peaks = peaks.values();
            peaks.any(|peak| peak.kind == kind && now - peak.seen_at < CALM)
        })
    }

    /// Whether a channel has a peak.
    pub fn is_peaking(&self, guild_id: GuildId, channel_id: ChannelId) -> bool {
        let now = Timestamp::now().as_millisecond();
        let peaks = lock(&self.detecting.watching.peaks);
        peaks.get(&guild_id).is_some_and(|peaks| {
            let mut peaks = peaks.values();
            peaks.any(|peak| peak.channel_id == Some(channel_id) && now - peak.seen_at < CALM)
        })
    }

    /// Ends peaks that have been calm, and forgets what channels no longer need.
    pub fn settle_peaks(self: &Arc<Self>) {
        for guild_id in self.detecting.scans.gated() {
            self.sight_peak(guild_id, PeakKind::Gate, None, 1);
        }

        let now = Timestamp::now().as_millisecond();
        lock(&self.detecting.watching.channels).retain(|_, channel| channel.forget_old(now));
        let mut ended = Vec::new();
        lock(&self.detecting.watching.peaks).retain(|guild_id, peaks| {
            peaks.retain(|_, peak| {
                let goes_on = now - peak.seen_at < CALM;
                if !goes_on {
                    ended.push((*guild_id, *peak));
                }
                goes_on
            });
            !peaks.is_empty()
        });

        for (guild_id, peak) in ended {
            self.tell_of_peak(guild_id, peak, false);
        }
    }

    fn tell_of_peak(self: &Arc<Self>, guild_id: GuildId, peak: Peak, has_started: bool) {
        // Its end is only posted once its start was.
        let mut turn = self.detecting.watching.posting.join((guild_id, peak.id()));
        let app = Arc::clone(self);
        self.in_background(guild_id, POST_PEAK, async move {
            turn.come().await;
            let settings = app.settings.guild(guild_id).await?;
            let told = if has_started {
                app.post_peak(&settings, &peak).await
            } else {
                app.end_peak_post(&settings, &peak).await
            };
            if let Err(failure) = told {
                let webhook = &settings.data.detection.risk_analysis.peaks.webhook;
                let channel_id = webhook.as_ref().map(|webhook| &webhook.channel_id);
                let place = Place {
                    channel_id: channel_id.and_then(|id| id.parse().ok()),
                    ..Place::server(guild_id)
                };
                app.report(&failure, POST_PEAK, place);
            }

            Ok(())
        });
    }

    fn render_peak(
        &self,
        settings: &GuildSettings,
        key: &str,
        peak: &Peak,
        roles: &[String],
    ) -> Result<Option<Object>, Failure> {
        match settings.render(key, peak.variables(roles))? {
            Rendered::Ready { body, .. } => Ok(Some(mentioning(body, roles))),
            Rendered::Skipped(_) => Ok(None),
            Rendered::Invalid(_) => Err(Failure::Other(format!(
                "the {key} response couldn't be rendered"
            ))),
        }
    }

    async fn post_peak(&self, settings: &GuildSettings, peak: &Peak) -> Result<(), Failure> {
        let detection = &settings.data.detection;
        let own = &detection.risk_analysis.peaks;
        let Some(saved) = own.webhook.as_ref().filter(|_| detection.enabled) else {
            return Ok(());
        };

        let key = (settings.id, peak.id());
        let pause = own.repeat_after_minutes * MINUTE;
        {
            let mut posts = lock(&self.detecting.watching.posts);
            let last = posts.get(&key);
            if last.is_some_and(|last| peak.started_at - last.started_at < pause) {
                return Ok(());
            }

            let post = Post {
                started_at: peak.started_at,
                url: saved.url.clone(),
                message_id: None,
            };
            posts.insert(key, post);
        }

        let roles = &own.mention_roles;
        let body = self.render_peak(settings, "detection.peak_started", peak, roles)?;
        if let (Some(body), Some(webhook)) = (body, Webhook::parse(&saved.url)) {
            let posted = self.discord.post(&webhook, &body, &[]).await?;
            if let Some(post) = lock(&self.detecting.watching.posts).get(&key) {
                post.message_id = Some(posted.id);
            }
        }

        Ok(())
    }

    async fn end_peak_post(&self, settings: &GuildSettings, peak: &Peak) -> Result<(), Failure> {
        let posted = {
            let mut posts = lock(&self.detecting.watching.posts);
            let post = posts.get(&(settings.id, peak.id()));
            let post = post.filter(|post| post.started_at == peak.started_at);
            post.and_then(|post| Some((Webhook::parse(&post.url)?, post.message_id?)))
        };
        let Some((webhook, id)) = posted else {
            return Ok(());
        };

        if let Some(body) = self.render_peak(settings, "detection.peak_ended", peak, &[])? {
            let edited = self.discord.edit_webhook_message(&webhook, id, &body, &[]);
            edited.await?;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use repaint_config::{Guild, Settings};

    #[test]
    fn tells_copies_from_other_messages() {
        let text = compared_text("Ｆree N1tro here!! ➜ bit.ly/x");
        assert_eq!(String::from_utf16(&text).unwrap(), "freen1troherebitlyx");
        let near = |other: &str| is_near_identical(&text, &compared_text(other));
        assert!(near("free n1tro here bit.ly/abc"));
        assert!(near("fre n1tro her bit.ly/xy"));
        assert!(!near("free n1tro here bit.ly/abcde"));
        assert!(!near("a message about something else"));
        assert!(!is_comparable(&compared_text("a b c d!")));
    }

    #[test]
    fn learns_what_is_usual_first() {
        let mut settings = Guild::read(json!({})).unwrap().detection.risk_analysis;
        settings.channel_spike.messages_per_minute = 5;
        settings.channel_spike.times_usual = 3;
        let mut traffic = Traffic::default();
        let start = 1_000 * HOUR;
        for minute in 0..5 {
            for message in 0..2 {
                let now = start + minute * MINUTE + message;
                assert!(traffic.message(&settings, now).is_none());
            }
        }

        // By then 1.6 a minute is usual.
        let now = start + 6 * MINUTE;

        for message in 0..7 {
            let spike = traffic.message(&settings, now + message);
            assert_eq!(spike.is_some(), message >= 4, "message {message}");
        }
    }
}
