//! Decides which messages and profiles are scanned, and what happens to what that finds.

use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    convert::Infallible,
    iter,
    sync::{Arc, Mutex},
    time::Duration,
};

use jiff::{
    SignedDuration, Timestamp, ToSpan,
    civil::{Time, date},
    tz::TimeZone,
};
use repaint_config::{
    detection::{
        AskJev, ContentAnalysis, MemberFacts, RiskCheck, Source, compile_scan_condition,
        custom_kind, member_values,
    },
    dictionaries::{Holds, read_dictionaries},
    expressions::{Outside, is_truthy},
    instance,
    tiers::{Limit, MAX_EVIDENCE_CONTENT_DAYS},
};
use repaint_database::tables::DetectionGapReason;
use repaint_responses::{Object, Rendered};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::Instant;

use super::{
    Case, NewGap, Observation, Producer,
    actions::{Outcome, is_forbidden},
    cases::utc_day,
    queue::{
        FoundMedia, GateReason, ImageBreaker, Job, MediaItem, Profile, Progress, QueueSettings,
        ScanQueue, Scanned, Started, Target, Unchecked,
    },
    risk::PeakKind,
    sampling::{
        Budget, ChannelHistory, ChannelPulse, ChannelShare, ContextMessage, EDIT_WINDOW,
        EditThrottle, HOT_WINDOW, LateEmbeds, PassedOver, QUICK_EDIT, Rating, RiskInputs, Sampler,
        Signs, rate_message,
    },
    scanner::{
        Asks, Bypass, FailureKind, Judges, KeptAnswer, MediaPolicy, Moderation, Screen,
        Surroundings, Terms, Withheld, embed_media, rule_terms, screen_text,
    },
    skips,
    store::Action,
};
use crate::{
    app::App,
    lib::{
        custom_commands::random,
        dashboard::Counts,
        discord::{NativeRule, Webhook},
        error_log::{Problem, Report},
        handling::{Failure, IncomingMessage, Place},
        logging::names,
        messages::AuthorSearch,
        settings::GuildSettings,
        utils::{
            Bounded, ChannelId, GuildId, Lines, MessageId, Recent, Remembered, RoleId, Turn,
            UserId, lock,
        },
        variables::{object, time},
    },
};

/// Where a message is and who sent it, as far as that decides whether it's read.
#[derive(Clone, Debug)]
pub struct Scope {
    /// Its channel, then what that's in.
    pub channel_ids: Vec<ChannelId>,
    /// Whether what a channel is in couldn't be told.
    pub is_chain_broken: bool,
    /// None when they aren't known.
    pub role_ids: Option<Vec<RoleId>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Verdict {
    Scanned,
    /// It may be something the server leaves out.
    Unknown,
    LeftOut,
}

impl Scope {
    pub fn channel_verdict(&self, settings: &ContentAnalysis) -> Verdict {
        let included = &settings.include_channels;
        let excluded = &settings.exclude_channels;
        let is_listed = |list: &[String]| self.channel_ids.iter().any(|id| names(list, *id));
        if is_listed(excluded) {
            return Verdict::LeftOut;
        }

        let is_included = included.is_empty() || is_listed(included);

        // A channel further up could be on either list.
        match is_included {
            _ if self.is_chain_broken && (!excluded.is_empty() || !is_included) => Verdict::Unknown,
            true => Verdict::Scanned,
            false => Verdict::LeftOut,
        }
    }

    pub fn verdict(&self, settings: &ContentAnalysis) -> Verdict {
        let author = author_verdict(settings, self.role_ids.as_deref());
        self.channel_verdict(settings).max(author)
    }

    /// Judges a job's place. A profile is in no channel, so only its member's roles count.
    pub fn verdict_for(&self, settings: &ContentAnalysis, is_profile: bool) -> Verdict {
        if is_profile {
            author_verdict(settings, self.role_ids.as_deref())
        } else {
            self.verdict(settings)
        }
    }
}

pub fn author_verdict(settings: &ContentAnalysis, roles: Option<&[RoleId]>) -> Verdict {
    if settings.immune_roles.is_empty() {
        return Verdict::Scanned;
    }

    let is_immune = |id: &RoleId| names(&settings.immune_roles, *id);
    match roles {
        None => Verdict::Unknown,
        Some(roles) if roles.iter().any(is_immune) => Verdict::LeftOut,
        Some(_) => Verdict::Scanned,
    }
}

const MINUTE: i64 = 60_000;
const HOUR: Duration = Duration::from_secs(60 * 60);

/// How long it's remembered that a message was taken up, in milliseconds.
const CLAIM: i64 = 86_400_000;

/// The same for a profile, which can change back.
const PROFILE_CLAIM: i64 = 10 * MINUTE;
const PROFILE_RISK: f64 = 0.2;

/// How many of a member's messages a flow's question can choose from.
const ASKED_CANDIDATES: u32 = 40;
const ASKED_RISK: f64 = 0.9;

/// The most messages known to be gone or withheld.
const MAX_HELD: usize = 10_000;

/// How many images a server is told of in an hour that nothing could check.
const UNCHECKED_PER_HOUR: u32 = 10;

const REPORT_EVERY: Duration = Duration::from_secs(10 * 60);

/// Everything scanning remembers. All of it is lost on a restart, which costs nothing but a few
/// messages' context.
pub struct Scans {
    pub judges: Judges,
    pub image_breaker: Mutex<ImageBreaker>,
    queue: Mutex<ScanQueue>,
    sampler: Mutex<Sampler>,
    pulse: Mutex<ChannelPulse>,
    history: Mutex<ChannelHistory>,
    embeds: Mutex<LateEmbeds>,
    edits: Mutex<EditThrottle>,
    passed: Mutex<PassedOver>,
    /// A message and the embeds Discord adds to it are taken up in order.
    arrivals: Lines<MessageId>,
    /// Messages whose text is withheld.
    held: Mutex<Bounded<MessageId, ()>>,
    /// Messages that were deleted.
    gone: Mutex<Bounded<MessageId, ()>>,
    answers: Mutex<Bounded<String, (Instant, KeptAnswer)>>,
    answers_kept_for: Duration,
    verdicts: Remembered<(GuildId, u64, i64), Arc<Verdicts>>,
    rules: Remembered<GuildId, NativeRules>,
    infractions: Remembered<(GuildId, UserId), i64>,
    /// How many images a server was told of that nothing could check, and since when.
    unchecked: Mutex<HashMap<GuildId, (Instant, u32)>>,
    reported: Recent<String>,
    mood: Mutex<Mood>,
}

type NativeRules = Result<Arc<Vec<NativeRule>>, DetectionGapReason>;

/// What decides how channels' moods are sampled.
struct Mood {
    sampler: Sampler,
    /// How many requests a server used in which minute.
    taken: Bounded<GuildId, (i64, i64)>,
    paused_until: i64,
}

impl Scans {
    pub fn has_openai(&self) -> bool {
        self.judges.openai.is_some()
    }

    pub fn new(instance: &instance::Detection) -> Self {
        let queue = QueueSettings {
            max_wait: instance.queue.max_wait as i64,
            gate_depth: instance.queue.gate_depth as usize,
            gate_cooldown: instance.queue.gate_cooldown as i64,
            max_running: instance.jev.max_concurrency as usize,
        };

        Self {
            judges: Judges::from_environment(&instance.jev),
            image_breaker: Mutex::default(),
            queue: Mutex::new(ScanQueue::new(queue)),
            sampler: Mutex::default(),
            pulse: Mutex::default(),
            history: Mutex::default(),
            embeds: Mutex::default(),
            edits: Mutex::default(),
            passed: Mutex::default(),
            arrivals: Lines::default(),
            held: Mutex::new(Bounded::new(MAX_HELD)),
            gone: Mutex::new(Bounded::new(MAX_HELD)),
            answers: Mutex::new(Bounded::new(instance.reuse.max_entries as usize)),
            answers_kept_for: Duration::from_millis(instance.reuse.lifetime as u64),
            verdicts: Remembered::new(10_000, Duration::from_secs(60)),
            rules: Remembered::new(1_000, Duration::from_secs(10 * 60)),
            infractions: Remembered::new(10_000, Duration::from_secs(30)),
            unchecked: Mutex::default(),
            reported: Recent::new(10_000),
            mood: Mutex::new(Mood {
                sampler: Sampler::default(),
                taken: Bounded::new(10_000),
                paused_until: 0,
            }),
        }
    }

    /// Gets the servers where OpenAI currently decides what Jev is asked about.
    pub fn gated(&self) -> Vec<GuildId> {
        lock(&self.queue).gated()
    }

    /// Takes a message's place in line, which has to happen as soon as it arrives.
    pub fn arrive(&self, id: MessageId) -> Turn<MessageId> {
        self.arrivals.join(id)
    }

    pub fn kept_answer(&self, key: &str) -> Option<KeptAnswer> {
        let mut answers = lock(&self.answers);
        let (kept_until, answer) = answers.get(key)?;
        (*kept_until > Instant::now()).then(|| answer.clone())
    }

    pub fn keep_answer(&self, key: String, answer: KeptAnswer) {
        let kept_until = Instant::now() + self.answers_kept_for;
        lock(&self.answers).insert(key, (kept_until, answer));
    }

    /// Notes what OpenAI answered anyone. Sampling moods waits when it's asked too much.
    pub fn heard(&self, outcome: &Moderation) {
        if let Err(failure) = outcome
            && let FailureKind::RateLimited(wait) = failure.kind
        {
            lock(&self.mood).paused_until = now() + wait.unwrap_or(MINUTE);
        }
    }

    fn is_running(&self) -> bool {
        self.judges.jev.is_some() && !lock(&self.queue).is_stopped()
    }

    /// Whether a message may still be read: it wasn't deleted, and its text isn't withheld.
    fn is_readable(&self, id: MessageId) -> bool {
        lock(&self.held).get(&id).is_none() && lock(&self.gone).get(&id).is_none()
    }
}

fn now() -> i64 {
    Timestamp::now().as_millisecond()
}

/// Whether a server has anything scanned.
fn is_scanning(settings: &GuildSettings) -> bool {
    let detection = &settings.data.detection;
    detection.enabled
        && detection.content_analysis.enabled
        && detection.has_content_flow(settings.limit(Limit::DetectionFlows) as usize)
}

fn signal_limit(settings: &GuildSettings) -> usize {
    settings.limit(Limit::CustomSignals) as usize
}

fn per_minute(settings: &GuildSettings) -> i64 {
    settings.limit(Limit::JevScansPerMinute)
}

/// Gets since when flagged content is kept.
pub fn content_since(settings: &GuildSettings) -> Timestamp {
    let days = settings
        .limit(Limit::SignalRetentionDays)
        .min(MAX_EVIDENCE_CONTENT_DAYS);
    Timestamp::now() - SignedDuration::from_hours(days * 24)
}

/// Whether a message may be scanned later although it wasn't now.
fn is_passable(reason: DetectionGapReason) -> bool {
    matches!(
        reason,
        DetectionGapReason::SampledOut
            | DetectionGapReason::NotEscalated
            | DetectionGapReason::OverBudget
    )
}

// Conditions on what's scanned.

/// Answers a condition, or none when something it reads isn't known.
fn holds(condition: &str, values: &Object) -> Option<bool> {
    if condition.is_empty() {
        return Some(true);
    }

    let expression = compile_scan_condition(condition).ok()?;
    if !expression
        .variables
        .iter()
        .all(|name| values.contains_key(name))
    {
        return None;
    }

    let mut outside = Outside {
        now: Timestamp::now().as_second(),
        random: &mut random,
    };
    let answer = expression.evaluate(values, &mut outside).ok()?;

    Some(is_truthy(&answer))
}

fn conditions(scanning: &ContentAnalysis) -> Vec<&str> {
    let bypass = &scanning.filter_bypass;
    let signals = scanning
        .custom_signals
        .iter()
        .filter(|signal| signal.enabled);
    iter::once(&scanning.media_when)
        .chain(bypass.enabled.then_some(&bypass.ask_when))
        .chain(signals.map(|signal| &signal.ask_when))
        .map(String::as_str)
        .filter(|condition| !condition.is_empty())
        .collect()
}

impl App {
    /// Looks up what a server's conditions read about a message.
    async fn condition_values(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
    ) -> Object {
        let conditions = conditions(&settings.data.detection.content_analysis);
        let compiled = conditions
            .iter()
            .filter_map(|it| compile_scan_condition(it).ok());
        let reads: HashSet<String> = compiled.flat_map(|it| it.variables).collect();
        if reads.is_empty() {
            return Object::new();
        }

        let guild_id = message.guild_id;
        let author_id = message.author.id;
        let active_infractions = if reads.contains("member.active_infractions") {
            self.held_infraction_count(guild_id, author_id).await
        } else {
            None
        };
        let member = message.member.as_deref();
        let joined_at = member.and_then(|member| member.joined_at);
        let facts = MemberFacts {
            is_member: member.map(|_| true),
            joined_at: joined_at.map(|at| time(at).as_millisecond()),
            role_ids: member.map(|member| member.roles.iter().map(RoleId::to_string).collect()),
            active_infractions,
        };

        let id = author_id.to_string();
        let mut values = member_values(Some(&id), Some(&facts), message.sent_at());
        let channel_id = message.channel_id;
        values.insert("channel.id".to_owned(), channel_id.to_string().into());

        if let Some(category_id) = self.category_of(guild_id, channel_id) {
            let category_id = category_id.unwrap_or_default();
            values.insert("channel.category_id".to_owned(), category_id.into());
        }

        values
    }

    async fn held_infraction_count(&self, guild_id: GuildId, id: UserId) -> Option<i64> {
        let count = async {
            let ids = HashSet::from([id]);
            let counts = self.count_active_infractions(guild_id, &ids).await?;
            Ok::<_, Failure>(counts.get(&id).copied().unwrap_or_default())
        };
        let counted = self.detecting.scans.infractions.get((guild_id, id), count);
        let operation = "Could not count infractions for a scan condition.";
        self.or_report("condition_infractions", operation, counted.await)
    }

    /// Reports a failure of something that happens for every message, but only now and then.
    fn or_report<T>(&self, key: &str, operation: &str, result: Result<T, Failure>) -> Option<T> {
        match result {
            Ok(value) => Some(value),
            Err(failure) => {
                if self.is_due(key) {
                    self.report(&failure, operation, Place::default());
                }
                None
            }
        }
    }

    fn is_due(&self, key: &str) -> bool {
        let reported = &self.detecting.scans.reported;
        reported.claim(key.to_owned(), REPORT_EVERY)
    }

    pub fn jev_refused_account(&self, message: &str) {
        let refused = Err(Failure::Other(message.to_owned()));
        let operation = "Jev refused Repaint's account. Check JEV_API_KEY and its funds.";
        self.or_report::<()>("account", operation, refused);
    }

    /// Decides what's asked about something, or none when nothing is scanned anymore.
    pub async fn scan_asks(&self, settings: &GuildSettings, job: &Job) -> Option<Asks> {
        if !is_scanning(settings) {
            return None;
        }

        let detection = &settings.data.detection;
        let scanning = &detection.content_analysis;
        let bypass = &scanning.filter_bypass;
        let limit = signal_limit(settings);
        let channel = self.media_policy(settings).await;
        if let Some(asked) = &job.asked {
            return Some(Asks {
                signals: Vec::from_iter(detection.askable_signal(asked, limit).cloned()),
                asks_bypass: false,
                reads_media: Some(false),
                unread: Vec::new(),
                channel,
            });
        }
        if job.profile().is_some() {
            return Some(Asks {
                signals: detection.account_signals(limit),
                // Blocked terms are looked for in names, not inside pictures.
                asks_bypass: bypass.enabled && !job.text.is_empty(),
                reads_media: Some(!job.media().items.is_empty()),
                unread: Vec::new(),
                channel,
            });
        }

        let mut unread = Vec::new();
        let mut asks = |condition: &str, input: String| {
            let answer = holds(condition, &job.values);
            if answer.is_none() {
                unread.push(input);
            }
            answer == Some(true)
        };

        let mut signals = detection.message_signals(limit);
        signals.retain(|signal| asks(&signal.ask_when, format!("custom_signal:{}", signal.id)));
        let asks_bypass = bypass.enabled && asks(&bypass.ask_when, "filter_bypass".to_owned());

        Some(Asks {
            signals,
            asks_bypass,
            reads_media: holds(&scanning.media_when, &job.values),
            unread,
            channel,
        })
    }

    /// Checks whether media may be read: what's flagged has to be shown somewhere that's
    /// age-restricted.
    async fn media_policy(&self, settings: &GuildSettings) -> MediaPolicy {
        let Some(webhook) = &settings.data.detection.alerts.webhook else {
            return MediaPolicy::Unset;
        };

        let place = self.check_alert_channel(settings.id, webhook, false).await;
        if place.is_ok() {
            return MediaPolicy::Ready;
        }

        if self.is_due(&format!("alert_channel:{}", settings.id)) {
            self.report_paused_alerts(settings, "Check a message's media.");
        }

        MediaPolicy::Paused
    }

    /// Gathers the terms that a message may be trying to get past a filter.
    pub async fn resolve_bypass(
        &self,
        settings: &GuildSettings,
        scope: &Scope,
        is_profile: bool,
    ) -> Bypass {
        let bypass = &settings.data.detection.content_analysis.filter_bypass;
        if !bypass.enabled {
            return Bypass::default();
        }

        let dictionaries = &settings.data.dictionaries;
        let words = read_dictionaries(dictionaries, &bypass.word_dictionaries, Holds::Words);
        let patterns =
            read_dictionaries(dictionaries, &bypass.pattern_dictionaries, Holds::Patterns);
        let mut gaps = Vec::new();
        let mut rules = Arc::default();
        if bypass.use_automod_rules {
            // Rules that can't be read aren't the same as having none.
            match self.native_rules(settings.id).await {
                Ok(read) => rules = read,
                Err(reason) => gaps.push(("automod_rules".to_owned(), reason)),
            }
        }

        if !words.missing.is_empty() || !patterns.missing.is_empty() {
            gaps.push(("dictionaries".to_owned(), DetectionGapReason::Failed));
        }

        let trigger = if is_profile { 6 } else { 1 };
        let roles = scope.role_ids.as_deref().unwrap_or_default();
        let applicable = rules.iter().filter(|rule| {
            rule.enabled
                && rule.trigger_type == trigger
                // A profile is in no channel.
                && (is_profile
                    || !rule.exempt_channels.iter().any(|id| scope.channel_ids.contains(id)))
                && !rule.exempt_roles.iter().any(|id| roles.contains(id))
        });

        let of_rules: Vec<_> = applicable.map(rule_terms).collect();
        let words = Vec::from_iter(words.entries);
        let patterns = Vec::from_iter(patterns.entries);
        let own = Terms {
            words: &words,
            patterns: &patterns,
            allowed: &[],
        };

        let of_rules = of_rules.iter().map(|[words, patterns, allowed]| Terms {
            words,
            patterns,
            allowed,
        });
        let groups: Vec<_> = iter::once(own).chain(of_rules).collect();
        let limit = self.detecting.instance.jev.bypass_characters as usize;
        let resolved = Bypass {
            gaps,
            ..Bypass::write(&groups, limit, is_profile)
        };
        if resolved.omitted > 0 && self.is_due(&format!("blocked_terms:{}", settings.id)) {
            self.errors.record(Report::new(
                settings.id,
                Problem::DetectionBlockedTerms,
                BYPASS_OPERATION,
            ));
        }

        resolved
    }

    /// Gets a server's own AutoMod rules, which are remembered for a while. So is that they
    /// can't be read.
    async fn native_rules(&self, guild_id: GuildId) -> NativeRules {
        let read = async {
            let found = self.discord.automod_rules(guild_id).await;
            Ok::<_, Infallible>(found.map(Arc::new).map_err(|error| {
                if is_forbidden(&error) {
                    let problem = Problem::DetectionAutomodRules;
                    let report = Report::new(guild_id, problem, BYPASS_OPERATION);
                    self.errors.record(report);
                    return DetectionGapReason::MissingPermission;
                }

                let operation = "Could not read AutoMod rules.";
                self.report(&error.into(), operation, Place::server(guild_id));

                DetectionGapReason::Unavailable
            }))
        };

        let Ok(rules) = self.detecting.scans.rules.get(guild_id, read).await;
        rules
    }
}

const BYPASS_OPERATION: &str = "Check messages for Filter bypass.";

// Who and what is scanned first.

/// What reviewers decided lately, which tells who to watch and which channels' flags are noise.
#[derive(Debug, Default)]
pub struct Verdicts {
    members: HashMap<UserId, f64>,
    false_shares: HashMap<ChannelId, f64>,
}

/// A case that was reviewed.
struct ReviewedCase {
    member_id: Option<UserId>,
    is_confirmed: bool,
    closed_at: i64,
    channel_ids: HashSet<ChannelId>,
}

/// How many times a case's part in a member's score halves before it's left out.
const HALVINGS: f64 = 4.0;

/// Counted with a channel's reviewed cases, so one dismissal alone says little.
const PRIOR_CASES: f64 = 3.0;

impl Verdicts {
    /// # Arguments
    ///
    /// * `half_life` - In milliseconds.
    fn of(cases: &[ReviewedCase], half_life: f64, now: i64) -> Self {
        let mut counts: HashMap<ChannelId, (f64, f64)> = HashMap::new();
        for case in cases {
            for id in &case.channel_ids {
                let (dismissed, reviewed) = counts.entry(*id).or_default();
                *reviewed += 1.0;
                *dismissed += f64::from(u8::from(!case.is_confirmed));
            }
        }

        let counts = counts.into_iter();
        let false_shares: HashMap<_, _> = counts
            .map(|(id, (dismissed, reviewed))| (id, dismissed / (reviewed + PRIOR_CASES)))
            .collect();
        let mut members: HashMap<UserId, f64> = HashMap::new();
        for case in cases.iter().filter(|case| case.is_confirmed) {
            let Some(member_id) = case.member_id else {
                continue;
            };
            let shares = case.channel_ids.iter().map(|id| false_shares[id]);
            let noise = shares.sum::<f64>() / case.channel_ids.len().max(1) as f64;
            let age = (now - case.closed_at).max(0) as f64;
            let halved = age / (half_life * (1.0 - noise / 2.0));
            *members.entry(member_id).or_default() += 0.5_f64.powf(halved);
        }

        Self {
            members,
            false_shares,
        }
    }

    fn false_share(&self, id: ChannelId) -> f64 {
        self.false_shares.get(&id).copied().unwrap_or_default()
    }

    /// Whether a member's messages in a channel are scanned first.
    fn is_priority(&self, id: UserId, channel_id: ChannelId, threshold: f64) -> bool {
        let score = self.members.get(&id).copied().unwrap_or_default();
        score >= threshold * (1.0 + self.false_share(channel_id))
    }
}

impl App {
    async fn rate(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
        has_media: bool,
        signs: Signs,
    ) -> Rating {
        let guild_id = settings.id;
        let channel_id = message.channel_id;
        let scanning = &settings.data.detection.content_analysis;
        let threshold = scanning.priority_threshold;
        let days = scanning.priority_half_life_days;

        let read = async {
            let half_life = (days * 86_400_000) as f64;
            let now = now();
            let since = now - (HALVINGS * half_life) as i64;
            let mut connection = self.database.get().await?;
            let cases = queries::reviewed(&mut connection, guild_id, since).await?;
            Ok::<_, Failure>(Arc::new(Verdicts::of(&cases, half_life, now)))
        };

        let key = (guild_id, threshold.to_bits(), days);
        let verdicts = self.detecting.scans.verdicts.get(key, read).await;
        let verdicts = self
            .or_report("priority", "Could not read priority members.", verdicts)
            .unwrap_or_default();

        let reviewers = &settings.data.detection.reviewer_roles;
        let mut roles = message.own_mentioned_roles().iter();

        // Only who's known: a member who isn't counts as nobody in particular.
        let mentions_moderator = roles.any(|id| names(reviewers, *id))
            || message.own_mentions().any(|id| {
                let member = self.cache.member(guild_id, id);
                member.is_some_and(|member| self.can_review_cases(settings, &member))
            });
        let member = message.member.as_ref();
        let joined_at = member.and_then(|member| member.joined_at);
        let rating = rate_message(&RiskInputs {
            has_media,
            mentions_moderator,
            signs,
            is_peaking: self.is_peaking(guild_id, channel_id),
            joined_ago: joined_at.map(|at| now() - time(at).as_millisecond()),
            is_priority: verdicts.is_priority(message.author.id, channel_id, threshold),
        });

        Rating {
            false_share: verdicts.false_share(channel_id),
            ..rating
        }
    }

    /// Decides whether a message is scanned, when a server has too few scans for all of them.
    fn is_picked(&self, settings: &GuildSettings, channel_id: ChannelId, rating: &Rating) -> bool {
        let mut sampler = lock(&self.detecting.scans.sampler);
        if !settings.data.detection.content_analysis.sampling {
            sampler.forget(settings.id);
            return true;
        }

        let budget = Budget {
            per_minute: per_minute(settings) as f64,
            per_day: settings.limit(Limit::JevScansPerDay) as f64,
        };

        sampler.pick(settings.id, channel_id, rating, budget, now(), random())
    }
}

// Messages as they arrive, change and go.

impl App {
    /// Takes up a new message. What its channel was just like is noted right away, and the rest
    /// happens in the background.
    pub fn observe_message(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &Arc<IncomingMessage>,
        scope: &Scope,
        turn: Turn<MessageId>,
    ) {
        // Nothing is counted for a server with AI Auto Moderation off.
        let is_from_bot = message.author.bot || message.webhook_id.is_some();
        if settings.data.detection.enabled && !is_from_bot {
            let counts = Counts {
                messages: 1,
                ..Counts::default()
            };
            let live = &self.dashboard.live;
            live.count(settings.id, counts, Some(message.channel_id));
        }

        if !is_scanning(settings) {
            return;
        }

        let scans = &self.detecting.scans;
        let verdict = scope.verdict(&settings.data.detection.content_analysis);

        // A message the server leaves out isn't read at all, even to be kept as context.
        if verdict == Verdict::LeftOut {
            return;
        }

        let text = message.scan_text();
        let mut signs = Signs::default();
        if verdict == Verdict::Scanned {
            let channel_id = message.channel_id;
            let context = as_context(message, text.clone(), scope);
            lock(&scans.history).record(channel_id, context);

            // What the channel has just been saying counts toward what's risky in it.
            signs = lock(&scans.pulse).message(
                channel_id,
                message.author.id,
                text.as_deref().unwrap_or_default(),
                message.reference_id(),
                now(),
            );
        }

        if !scans.is_running() || is_from_bot {
            return;
        }

        let app = Arc::clone(self);
        let settings = Arc::clone(settings);
        let message = Arc::clone(message);
        let scope = scope.clone();
        self.in_background(
            settings.id,
            "Could not take up a message to scan.",
            async move {
                let _turn = turn;
                app.take_up(&settings, &message, scope, text, signs).await
            },
        );
    }

    async fn take_up(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
        scope: Scope,
        text: Option<String>,
        signs: Signs,
    ) -> Result<(), Failure> {
        let detection = &settings.data.detection;
        let scanning = &detection.content_analysis;
        let max_items = self.detecting.instance.media.max_items as usize;
        let media = FoundMedia::of(message, max_items);
        let has_media = !media.is_empty();
        let policy = if has_media {
            self.media_policy(settings).await
        } else {
            MediaPolicy::Unset
        };

        // Without a usable alert channel media is left alone, so only text is worth scanning.
        if text.is_none() && policy != MediaPolicy::Ready {
            return Ok(());
        }

        // Nothing to ask about, and nothing that should have been checked.
        if !self.has_checks(settings, &scope).await {
            return Ok(());
        }

        let key = message.id.to_string();
        if !self.claim_scan(settings.id, &key, CLAIM).await {
            return Ok(());
        }

        let is_known = scope.verdict(scanning) == Verdict::Scanned;
        let rating = if is_known {
            self.rate(settings, message, has_media, signs).await
        } else {
            Rating::default()
        };
        let job = self.job_for(settings, message, scope, text, &rating, media);
        let job = Arc::new(Job {
            backs_up_images: scanning.image_backup && policy == MediaPolicy::Ready,
            ..job.await
        });

        // Whether the server leaves it out can't be told, so it isn't read, and that's a gap.
        if !is_known {
            let gap = job.gap("message_text", DetectionGapReason::Unavailable);
            return self.submit_gaps(settings, vec![gap]).await;
        }

        // A heated channel has what it lately passed over looked at after all.
        if scanning.rescan_hot_channels && rating.is_routed {
            let app = Arc::clone(self);
            let own = Arc::clone(settings);
            let channel_id = message.channel_id;
            let operation = "Could not scan a channel's passed-over messages.";
            self.in_background(settings.id, operation, async move {
                app.rescan_passed(&own, channel_id).await
            });
        }

        if !self.is_picked(settings, message.channel_id, &rating) {
            // It isn't queued, and neither are embeds that arrive for it.
            let reason = DetectionGapReason::SampledOut;
            lock(&self.detecting.scans.queue).skip(job, reason, per_minute(settings), now());
            self.go_on_scanning();
            return Ok(());
        }

        let unreadable = embed_media(message.embeds.iter()).unchecked;
        lock(&self.detecting.scans.embeds).watch(message.id, &job, unreadable, now());
        self.enqueue_scan(settings, job);

        Ok(())
    }
}

fn as_context(message: &IncomingMessage, text: Option<String>, scope: &Scope) -> ContextMessage {
    ContextMessage {
        id: Some(message.id),
        author_id: message.author.id,
        text,
        attachment_count: message.attachments.len(),
        role_ids: scope.role_ids.clone(),
    }
}

/// Whether a message was edited so soon after it was sent that it looks like hiding something.
fn is_quick_edit(message: &IncomingMessage) -> bool {
    let edited = message.edited_at;
    edited.is_some_and(|edited| edited - message.sent_at() <= QUICK_EDIT)
}

impl App {
    /// Whether anything would be asked about a message, or should have been.
    async fn has_checks(&self, settings: &GuildSettings, scope: &Scope) -> bool {
        let detection = &settings.data.detection;
        if !detection.message_signals(signal_limit(settings)).is_empty() {
            return true;
        }
        let bypass = self.resolve_bypass(settings, scope, false).await;
        bypass.instructions.is_some() || !bypass.gaps.is_empty()
    }

    /// Describes the scan of a message.
    async fn job_for(
        &self,
        settings: &GuildSettings,
        message: &IncomingMessage,
        scope: Scope,
        text: Option<String>,
        rating: &Rating,
        media: FoundMedia,
    ) -> Job {
        let scanning = &settings.data.detection.content_analysis;
        Job {
            guild_id: message.guild_id,
            target: Target::Message {
                id: message.id,
                channel_id: message.channel_id,
            },
            author_id: message.author.id,
            text: text.unwrap_or_default(),
            attachment_count: message.attachments.len(),
            observed_at: as_time(message.sent_at()),
            renews: None,
            reply_to: message.reply_to(),
            scope,
            values: self.condition_values(settings, message).await,
            risk: rating.risk,
            enqueued_at: now(),
            is_routed: rating.is_routed,
            read_for: if scanning.sampling {
                rating.reasons.clone()
            } else {
                Vec::new()
            },
            backs_up_images: false,
            is_follow_up: false,
            is_rescan: false,
            may_be_rescanned: scanning.rescan_hot_channels,
            asked: None,
            screening: Arc::default(),
            progress: Mutex::new(Progress {
                media,
                ..Progress::default()
            }),
        }
    }

    fn enqueue_scan(self: &Arc<Self>, settings: &GuildSettings, job: Arc<Job>) {
        let per_minute = per_minute(settings);
        lock(&self.detecting.scans.queue).enqueue(job, per_minute, now());
        self.go_on_scanning();
    }

    /// Takes up embeds that Discord added to a message after it was sent.
    pub async fn observe_embeds(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
        mut turn: Turn<MessageId>,
    ) -> Result<(), Failure> {
        let scans = &self.detecting.scans;
        if message.edited_at.is_some() || message.embeds.is_empty() || !scans.is_running() {
            return Ok(());
        }

        // It may still be taken up itself.
        turn.come().await;
        let found = embed_media(message.embeds.iter());
        let limit = self.detecting.instance.media.max_items as usize;
        let added = lock(&scans.embeds).take(message.id, found, limit, now());
        let Some(mut job) = added else {
            return Ok(());
        };

        let scanning = &settings.data.detection.content_analysis;
        if !is_scanning(settings) || job.scope.verdict(scanning) != Verdict::Scanned {
            return Ok(());
        }

        let policy = self.media_policy(settings).await;

        // Without an alert channel, media is left alone.
        if policy == MediaPolicy::Unset {
            return Ok(());
        }

        let urls: Vec<_> = job.media().items.into_iter().map(|item| item.url).collect();
        let key = format!("{}:embeds:{}", message.id, short_hash(&urls.join(" ")));
        if !self.claim_scan(settings.id, &key, CLAIM).await {
            return Ok(());
        }

        // While media can't be read, only that is recorded. The text was already scanned.
        if policy == MediaPolicy::Paused {
            job.text.clear();
        }

        let job = Arc::new(job);

        // Later embeds may still join it.
        lock(&scans.embeds).follow(message.id, &job);
        self.enqueue_scan(settings, job);

        Ok(())
    }

    /// Takes up an edit, unless the message was edited a moment ago. Then it waits.
    pub async fn observe_edit(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &Arc<IncomingMessage>,
    ) -> Result<(), Failure> {
        let scans = &self.detecting.scans;
        if is_quick_edit(message) {
            lock(&scans.pulse).edited(message.channel_id, now());
        }

        if !scans.is_running() || message.author.bot || message.webhook_id.is_some() {
            return Ok(());
        }

        let rescans = settings.data.detection.content_analysis.rescan_edits;
        if !is_scanning(settings) || !rescans || !lock(&scans.edits).offer(message, now()) {
            return Ok(());
        }

        self.rescan_edit(settings, message).await
    }

    async fn rescan_edit(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &IncomingMessage,
    ) -> Result<(), Failure> {
        let scans = &self.detecting.scans;
        let scanning = &settings.data.detection.content_analysis;
        let guild_id = settings.id;
        let id = message.id;
        let channel_id = message.channel_id;
        let Some(edited) = message.edited_at.filter(|_| scans.is_running()) else {
            return Ok(());
        };

        let scope = self.scope_of(message);
        if !is_scanning(settings)
            || !scanning.rescan_edits
            || scope.verdict(scanning) != Verdict::Scanned
        {
            return Ok(());
        }
        let Some(text) = message.scan_text() else {
            return Ok(());
        };

        // What was last read of it says whether anything changed. Where nothing is held of it, it
        // counts as changed.
        let is_same = {
            let mut history = lock(&scans.history);
            let kept = history.find(channel_id, id);
            kept.is_some_and(|kept| kept.text.as_ref() == Some(&text))
        };
        if is_same || lock(&scans.held).get(&id).is_some() {
            return Ok(());
        }

        let withheld = self.withheld_among(guild_id, &[id]).await?;
        if withheld.contains(&id) || !self.has_checks(settings, &scope).await {
            return Ok(());
        }

        let of_edit = format!("{id}:edit:{edited}");
        let of_minute = format!("{id}:minute");
        if !self.open_rescan(guild_id, &of_edit, CLAIM).await
            || !self
                .open_rescan(guild_id, &of_minute, EDIT_WINDOW - 1_000)
                .await
            || !self.take_rescan(settings, message.author.id).await
        {
            return Ok(());
        }

        let context = as_context(message, Some(text.clone()), &scope);
        if let Some(kept) = lock(&scans.history).find(channel_id, id) {
            *kept = context;
        }

        let signs = Signs {
            is_edited: is_quick_edit(message),
            ..Signs::default()
        };
        let rating = self.rate(settings, message, false, signs).await;

        let mut connection = self.database.get().await?;
        let kinds = queries::reviewed_kinds(&mut connection, guild_id, id).await?;
        drop(connection);

        // An edit can't add files, and its links' embeds aren't read again.
        let media = FoundMedia::default();
        let job = self.job_for(settings, message, scope, Some(text), &rating, media);
        let job = Job {
            observed_at: as_time(edited),
            renews: Some((kinds, edited)),
            is_rescan: true,
            may_be_rescanned: false,
            ..job.await
        };

        self.enqueue_scan(settings, Arc::new(job));

        Ok(())
    }

    /// Scans what a channel's messages lately said that wasn't scanned, since it turned heated.
    async fn rescan_passed(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        channel_id: ChannelId,
    ) -> Result<(), Failure> {
        let scans = &self.detecting.scans;
        let guild_id = settings.id;
        if !lock(&scans.passed).has(channel_id, now())
            || !self
                .open_rescan(guild_id, &format!("{channel_id}:hot"), HOT_WINDOW)
                .await
        {
            return Ok(());
        }

        let jobs = lock(&scans.passed).take(channel_id, now());
        let ids: Vec<_> = jobs.iter().filter_map(|job| job.message_id()).collect();
        let withheld = self.withheld_among(guild_id, &ids).await?;
        for job in jobs {
            let Some(id) = job.message_id() else {
                continue;
            };
            if withheld.contains(&id) || lock(&scans.held).get(&id).is_some() {
                continue;
            }

            // Its own claim: the one it arrived under still holds.
            if !self
                .open_rescan(guild_id, &format!("{id}:passed"), CLAIM)
                .await
                || !self.take_rescan(settings, job.author_id).await
            {
                continue;
            }

            // Off the list of those not scanned, before what it finds can open a case.
            let listed = [(id, job.author_id, channel_id)];
            self.remove_skips(settings, &listed).await?;
            let again = Job {
                screening: Arc::default(),
                is_routed: true,
                is_rescan: true,
                may_be_rescanned: false,
                enqueued_at: now(),
                ..job.again(job.media())
            };

            self.enqueue_scan(settings, Arc::new(again));
        }

        Ok(())
    }

    /// Forgets messages that were deleted.
    pub fn forget_scanned(&self, channel_id: ChannelId, ids: &[MessageId]) {
        let scans = &self.detecting.scans;
        for id in ids {
            lock(&scans.history).forget(channel_id, *id);
            lock(&scans.embeds).forget(*id);
            lock(&scans.edits).forget(*id);
            lock(&scans.passed).forget(channel_id, *id);
            lock(&scans.gone).insert(*id, ());
        }
    }

    /// Forgets a text that nobody may see, so it's never context for another message.
    pub fn forget_withheld(self: &Arc<Self>, job: &Job) {
        let (Some(id), Some(channel_id)) = (job.message_id(), job.channel_id()) else {
            // A profile value withheld is kept as such, so it's never sent again.
            if job.withheld().is_some() {
                self.remember_withheld(job);
            }
            return;
        };

        let scans = &self.detecting.scans;
        lock(&scans.history).forget(channel_id, id);
        lock(&scans.passed).forget(channel_id, id);

        if job.withheld().is_some() {
            lock(&scans.held).insert(id, ());
        }
    }

    async fn withheld_among(
        &self,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> Result<HashSet<MessageId>, Failure> {
        if ids.is_empty() {
            return Ok(HashSet::new());
        }
        let mut connection = self.database.get().await?;
        Ok(queries::withheld(&mut connection, guild_id, ids).await?)
    }
}

fn as_time(milliseconds: i64) -> Timestamp {
    Timestamp::from_millisecond(milliseconds).unwrap_or_default()
}

fn short_hash(text: &str) -> String {
    let hash = Sha256::digest(text);
    hash.iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

// Running the queue.

impl App {
    /// Starts what there's room for, and records what wasn't scanned.
    fn go_on_scanning(self: &Arc<Self>) {
        let now = now();
        let (started, skipped, unchecked) = {
            let mut queue = lock(&self.detecting.scans.queue);
            let started = queue.start(now);
            (started, queue.take_skipped(), queue.take_unchecked(now))
        };
        for (job, reason) in skipped {
            self.scan_skipped(job, reason);
        }

        for unchecked in unchecked {
            let app = Arc::clone(self);
            let operation = "Could not record what wasn't scanned.";
            self.in_background(unchecked.guild_id, operation, async move {
                app.record_unchecked(unchecked).await
            });
        }

        for started in started {
            let app = Arc::clone(self);
            self.tasks.spawn(async move { app.run_scan(started).await });
        }
    }

    async fn run_scan(self: Arc<Self>, Started { job, is_gated }: Started) {
        let started_at = Instant::now();

        // A task of its own, so a crash doesn't take up room for good.
        let scan = tokio::spawn({
            let app = Arc::clone(&self);
            let job = Arc::clone(&job);
            async move { app.scan(&job, is_gated).await }
        });
        let scanned = scan
            .await
            .unwrap_or_else(|error| Err(Failure::Other(format!("the scan crashed: {error}"))))
            .unwrap_or_else(|failure| {
                self.report(
                    &failure,
                    "Could not scan content.",
                    Place::server(job.guild_id),
                );
                Scanned::Skipped(DetectionGapReason::Failed)
            });

        if matches!(scanned, Scanned::Done(_)) {
            let counts = Counts {
                scanned: 1,
                ..Counts::default()
            };
            let live = &self.dashboard.live;
            live.count(job.guild_id, counts, job.channel_id());
            live.scan_took(job.guild_id, started_at.elapsed());
            self.sample_mood_soon(&job);
        }

        lock(&self.detecting.scans.queue).finish(job, scanned, now());
        self.go_on_scanning();
    }

    fn scan_skipped(self: &Arc<Self>, job: Arc<Job>, reason: DetectionGapReason) {
        if !is_passable(reason) {
            return;
        }

        // Something passed over can still say something of its channel's mood.
        self.sample_mood_soon(&job);
        if let Some(channel_id) = job.channel_id()
            && job.may_be_rescanned
            && job.withheld().is_none()
        {
            lock(&self.detecting.scans.passed).add(channel_id, job, now());
        }
    }

    async fn record_unchecked(self: &Arc<Self>, unchecked: Unchecked) -> Result<(), Failure> {
        let settings = self.settings.guild(unchecked.guild_id).await?;
        let skips = unchecked.skips;

        // The rest was decided, not missed.
        let missed = skips
            .iter()
            .filter(|skip| {
                let reason = skip.reason;
                reason != DetectionGapReason::NotEscalated
                    && reason != DetectionGapReason::SampledOut
            })
            .count();

        if missed > 0 {
            self.sight_peak(settings.id, PeakKind::Degraded, None, missed as i64);
        }

        if !skips.is_empty() {
            let counts = Counts {
                not_checked: skips.len() as i64,
                ..Counts::default()
            };
            self.dashboard.live.count(settings.id, counts, None);
            self.skip_messages(&settings, &skips).await?;
        }

        self.submit_gaps(&settings, unchecked.gaps).await
    }

    pub(super) async fn submit_gaps(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        gaps: Vec<NewGap>,
    ) -> Result<(), Failure> {
        if gaps.is_empty() {
            return Ok(());
        }
        let observation = Observation {
            signals: Vec::new(),
            gaps,
        };
        self.submit_content(settings, &observation).await
    }

    /// Sends what scans found. What's new counts toward its channel's surge and its share of
    /// sampled scans.
    pub async fn submit_content(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        observation: &Observation,
    ) -> Result<(), Failure> {
        let producer = Producer::Own(Source::Content);
        let done = self
            .submit_signals(settings, &producer, observation)
            .await?;
        let stored = observation
            .signals
            .iter()
            .zip(&done.signals)
            .filter(|(_, result)| result.is_stored());
        let channel_ids: Vec<ChannelId> = stored
            .filter_map(|(signal, _)| signal.channel_id.as_ref()?.parse().ok())
            .collect();
        for id in &channel_ids {
            lock(&self.detecting.scans.sampler).flagged(settings.id, *id);
        }

        self.content_flagged(settings, &channel_ids);

        Ok(())
    }

    /// Does what scanning does every second.
    pub async fn tick_scans(self: &Arc<Self>) -> Result<(), Failure> {
        let scans = &self.detecting.scans;
        let now = now();
        lock(&scans.queue).sweep(now);
        self.go_on_scanning();

        lock(&scans.pulse).sweep(now);
        lock(&scans.passed).sweep(now);
        let due = lock(&scans.edits).due(now);
        for edit in due {
            let app = Arc::clone(self);
            let operation = "Could not scan an edited message.";
            self.in_background(edit.guild_id, operation, async move {
                let settings = app.settings.guild(edit.guild_id).await?;
                app.rescan_edit(&settings, &edit).await
            });
        }

        Ok(())
    }

    /// Gives up on all that waits. Scans that already started still finish.
    pub fn stop_scans(self: &Arc<Self>) {
        lock(&self.detecting.scans.queue).stop(now());
        self.go_on_scanning();
    }

    /// Whether a server may be told of one more image that nothing could check.
    pub fn may_flag_unchecked(&self, guild_id: GuildId) -> bool {
        let mut unchecked = lock(&self.detecting.scans.unchecked);
        unchecked.retain(|_, (since, _)| since.elapsed() < HOUR);
        let (_, count) = unchecked.entry(guild_id).or_insert((Instant::now(), 0));
        *count += 1;
        *count <= UNCHECKED_PER_HOUR
    }

    /// Describes how a server's scanning is doing, for the dashboard.
    pub async fn describe_scanning(&self, settings: &GuildSettings) -> Result<Value, Failure> {
        let detection = &settings.data.detection;
        let scans = &self.detecting.scans;
        if !detection.enabled || !detection.content_analysis.enabled {
            return Ok(json!({ "state": "off" }));
        }
        if scans.judges.jev.is_none() {
            return Ok(json!({ "state": "unconfigured" }));
        }

        let asks = !detection.message_signals(signal_limit(settings)).is_empty()
            || detection.content_analysis.filter_bypass.enabled;
        if !is_scanning(settings) || !asks {
            return Ok(json!({ "state": "no_flow" }));
        }

        let today = Timestamp::now();

        let mut connection = self.database.get().await?;
        let scanned = queries::day(&mut connection, settings.id, &utc_day(today)).await?;
        let (tokens, month) =
            queries::month(&mut connection, settings.id, &utc_month(today)).await?;
        let unlisted = skips::unlisted(&mut connection, settings.id).await?;
        drop(connection);

        let images = match &detection.alerts.webhook {
            _ if !self.detecting.instance.jev.images => "never",
            None => "no_alert_channel",
            Some(webhook) => {
                let place = self.check_alert_channel(settings.id, webhook, false).await;
                match place {
                    Err(_) => "alert_channel_paused",
                    Ok(_) if lock(&scans.image_breaker).allows_images(now()) => "checked",
                    Ok(_) => "paused",
                }
            }
        };

        let queue = lock(&scans.queue).status(settings.id, now());
        let (p50, p95) = self.dashboard.live.scan_times(settings.id);

        Ok(json!({
            "state": "on",
            "waiting": queue.waiting,
            "oldestWaitMs": queue.oldest_wait,
            "gate": queue.gate.map(GateReason::name),
            "isPaused": queue.is_paused,
            "scansToday": scanned,
            "unlisted": unlisted,
            "scansPerDay": settings.limit(Limit::JevScansPerDay),
            "scansPerMinute": per_minute(settings),
            "tokensThisMonth": tokens,
            "scansThisMonth": month,
            "tokensPerMonth": settings.limit(Limit::JevTokensPerMonth),
            "budgetResetsAt": budget_resets_at(today),
            "isScreening": scans.has_openai(),
            "images": images,
            "scanMs": { "p50": p50, "p95": p95 },
        }))
    }

    /// Gets how a server's scans are shared among its channels, if they're sampled.
    pub fn scan_shares(&self, settings: &GuildSettings) -> Vec<ChannelShare> {
        if settings.data.detection.content_analysis.sampling {
            lock(&self.detecting.scans.sampler).shares(settings.id)
        } else {
            Vec::new()
        }
    }
}

// Limits that are counted in Redis, for every process together.

impl App {
    /// # Returns
    ///
    /// Whether something wasn't claimed yet. It is now.
    pub async fn claim_key(&self, key: String, milliseconds: i64) -> Result<bool, Failure> {
        let claimed: Option<String> = redis::cmd("SET")
            .arg(key)
            .arg("1")
            .arg("PX")
            .arg(milliseconds)
            .arg("NX")
            .query_async(&mut self.redis.clone())
            .await
            .map_err(redis_failed)?;

        Ok(claimed.is_some())
    }

    /// Counts one more of something, which is forgotten after a while.
    pub async fn count_key(&self, key: String, milliseconds: i64) -> Result<i64, Failure> {
        let mut redis = self.redis.clone();
        let count: i64 = redis::cmd("INCR")
            .arg(&key)
            .query_async(&mut redis)
            .await
            .map_err(redis_failed)?;
        if count == 1 {
            redis::cmd("PEXPIRE")
                .arg(&key)
                .arg(milliseconds)
                .query_async::<()>(&mut redis)
                .await
                .map_err(redis_failed)?;
        }

        Ok(count)
    }

    /// Takes up something to scan, unless another process did. Without Redis it's scanned.
    async fn claim_scan(&self, guild_id: GuildId, name: &str, milliseconds: i64) -> bool {
        let key = format!("repaint:detection:scan:{guild_id}:{name}");
        let claimed = self.claim_key(key, milliseconds).await;
        let operation = "Could not claim a message to scan.";
        self.or_report("claim", operation, claimed).unwrap_or(true)
    }

    /// The same for scanning something again. Without Redis it isn't.
    async fn open_rescan(&self, guild_id: GuildId, name: &str, milliseconds: i64) -> bool {
        let key = format!("repaint:detection:rescan:{guild_id}:{name}");
        let opened = self.claim_key(key, milliseconds).await;
        self.or_report("rescan_limits", RESCAN_LIMITS, opened)
            .unwrap_or(false)
    }

    /// Takes one of the times that a member's messages are scanned again in a day.
    async fn take_rescan(&self, settings: &GuildSettings, id: UserId) -> bool {
        let day = utc_day(Timestamp::now());
        let key = format!("repaint:detection:rescan:{}:member:{id}:{day}", settings.id);
        let taken = self.count_key(key, 2 * CLAIM).await;
        let taken = self.or_report("rescan_limits", RESCAN_LIMITS, taken);
        let limit = settings.data.detection.content_analysis.rescans_per_member;
        taken.is_some_and(|taken| taken <= limit)
    }

    /// Takes one of the requests that Repaint's Jev account has this minute.
    ///
    /// # Returns
    ///
    /// How long to wait when none is left, in milliseconds.
    pub async fn take_jev_slot(&self) -> i64 {
        let now = now();
        let key = format!("repaint:detection:jev:{}", now / MINUTE);
        let used = self.count_key(key, 2 * MINUTE).await;

        // Jev enforces its own limit too, and answers with how long to wait.
        let used = self.or_report("account_limit", "Could not count a Jev request.", used);
        let limit = self.detecting.instance.jev.requests_per_minute;

        if used.is_some_and(|used| used > limit) {
            MINUTE - now % MINUTE
        } else {
            0
        }
    }
}

const RESCAN_LIMITS: &str = "Could not check the limits on scanning again.";

pub fn redis_failed(error: redis::RedisError) -> Failure {
    Failure::Other(format!("Redis failed: {error}"))
}

// A server's scans by the day and tokens by the month.

fn utc_month(time: Timestamp) -> String {
    time.strftime("%Y-%m").to_string()
}

/// Gets when a month's tokens start over, in seconds since 1970.
pub fn budget_resets_at(now: Timestamp) -> i64 {
    let today = TimeZone::UTC.to_datetime(now).date();
    let first = date(today.year(), today.month(), 1);
    let next = first.saturating_add(1.month());
    let next = TimeZone::UTC.to_timestamp(next.to_datetime(Time::midnight()));
    next.map_or(0, Timestamp::as_second)
}

impl App {
    /// Takes one of a server's scans of the day.
    ///
    /// # Arguments
    ///
    /// * `profile_limit` - The most that profiles may use, when it's for one.
    ///
    /// # Returns
    ///
    /// The day, or none when no scan is left.
    pub async fn take_daily_scan(
        &self,
        settings: &GuildSettings,
        profile_limit: Option<i64>,
    ) -> Result<Option<String>, Failure> {
        let limit = settings.limit(Limit::JevScansPerDay);
        let day = utc_day(Timestamp::now());

        let mut connection = self.database.get().await?;
        let scans =
            queries::take_scan(&mut connection, settings.id, &day, limit, profile_limit).await?;

        // The sampler paces the day by this. A profile refused its share says nothing of the day
        // as a whole.
        if scans.is_some() || profile_limit.is_none() {
            let scans = scans.map_or(limit, i64::from);
            lock(&self.detecting.scans.sampler).spent(settings.id, scans, now());
        }

        Ok(scans.map(|_| day))
    }

    pub async fn return_daily_scan(&self, guild_id: GuildId, day: &str, is_profile: bool) {
        let returned = async {
            let mut connection = self.database.get().await?;
            queries::return_scan(&mut connection, guild_id, day, is_profile).await?;
            Ok::<_, Failure>(())
        };
        if let Err(failure) = returned.await {
            let operation = "Could not give back a daily scan.";
            self.report(&failure, operation, Place::server(guild_id));
        }
    }

    pub async fn has_monthly_tokens(&self, settings: &GuildSettings) -> Result<bool, Failure> {
        let month = utc_month(Timestamp::now());
        let mut connection = self.database.get().await?;
        let (tokens, _) = queries::month(&mut connection, settings.id, &month).await?;
        Ok(i64::from(tokens) < settings.limit(Limit::JevTokensPerMonth))
    }

    pub fn spend_tokens_soon(self: &Arc<Self>, settings: &Arc<GuildSettings>, tokens: i64) {
        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        let operation = "Could not count a scan's AI tokens.";
        self.in_background(settings.id, operation, async move {
            app.spend_tokens(&own, tokens).await
        });
    }

    /// Counts tokens, and lets a server know once when most or all of a month's are used.
    async fn spend_tokens(&self, settings: &GuildSettings, tokens: i64) -> Result<(), Failure> {
        let now = Timestamp::now();
        let month = utc_month(now);
        let tokens = i32::try_from(tokens).unwrap_or(i32::MAX);

        let mut connection = self.database.get().await?;
        let total = queries::add_tokens(&mut connection, settings.id, &month, tokens).await?;
        let limit = settings.limit(Limit::JevTokensPerMonth);
        let used = match limit {
            ..=0 => 100.0,
            limit => f64::from(total) / limit as f64 * 100.0,
        };
        let Some(share) = [100, 80]
            .into_iter()
            .find(|share| used >= f64::from(*share))
        else {
            return Ok(());
        };
        if !queries::claim_notice(&mut connection, settings.id, &month, share).await? {
            return Ok(());
        }
        drop(connection);

        let Some(saved) = &settings.data.detection.alerts.webhook else {
            return Ok(());
        };

        let variables = object!({
            "detection_budget_used": share,
            "detection_budget_resets_timestamp": budget_resets_at(now),
        });
        let key = match share {
            100 => "detection.budget_used",
            _ => "detection.budget_low",
        };
        let rendered = settings.render(key, variables)?;
        if let (Rendered::Ready { mut body, .. }, Some(webhook)) =
            (rendered, Webhook::parse(&saved.url))
        {
            body["allowed_mentions"] = json!({ "parse": [] });
            self.discord.post(&webhook, &body, &[]).await?;
        }

        Ok(())
    }

    /// Deletes the counts of days and months that are over.
    pub async fn sweep_scan_budgets(&self) -> Result<(), Failure> {
        let now = Timestamp::now();
        let yesterday = utc_day(now - SignedDuration::from_hours(24));
        let mut connection = self.database.get().await?;
        queries::delete_budgets(&mut connection, &yesterday, &utc_month(now)).await?;
        Ok(())
    }
}

// What Jev reads beside a message.

impl App {
    pub async fn surroundings(
        &self,
        settings: &GuildSettings,
        job: &Job,
    ) -> Result<Surroundings, Failure> {
        let Target::Message { id, channel_id } = job.target else {
            // A profile has no conversation around it.
            return Ok(Surroundings::default());
        };

        let guild_id = settings.id;
        let scanning = &settings.data.detection.content_analysis;
        let limits = &scanning.context;

        // Each author is looked up once, since a conversation repeats them.
        let mut looked_up = HashMap::new();
        let mut reply_chain = Vec::new();
        let mut reply_to = job.reply_to;

        // A reply left out still counts toward how far the chain is followed.
        for _ in 0..limits.reply_chain {
            let Some(id) = reply_to else {
                break;
            };

            let message = self.messages.get(guild_id, id).await?;
            let Some(message) = message.filter(|message| !message.is_deleted) else {
                break;
            };

            reply_to = message.reference_id;
            let author_id = message.author_id;
            let place = Some(message.channel_id);

            if self
                .may_read(settings, &mut looked_up, author_id, place)
                .await
            {
                reply_chain.push(ContextMessage {
                    id: Some(message.id),
                    author_id,
                    text: message.content,
                    attachment_count: message.attachment_urls.len(),
                    role_ids: None,
                });
            }
        }

        // Recent messages are judged by their authors' roles as they arrived.
        let channel = self
            .scope_in(guild_id, channel_id, None)
            .channel_verdict(scanning);
        let mut recent = match channel {
            Verdict::Scanned => lock(&self.detecting.scans.history).before(channel_id, id),
            _ => Vec::new(),
        };
        recent.retain(|message| {
            author_verdict(scanning, message.role_ids.as_deref()) == Verdict::Scanned
        });
        let extra = recent.len().saturating_sub(limits.recent_messages as usize);
        recent.drain(..extra);

        let ids: Vec<_> = reply_chain
            .iter()
            .chain(&recent)
            .filter_map(|message| message.id)
            .collect();
        let withheld = self.withheld_among(guild_id, &ids).await?;
        let is_kept =
            |message: &ContextMessage| message.id.is_none_or(|id| !withheld.contains(&id));
        reply_chain.retain(is_kept);
        recent.retain(is_kept);

        let mut earlier_flagged = Vec::new();

        if limits.earlier_flagged > 0 {
            let since = content_since(settings);

            let mut connection = self.database.get().await?;
            let found = queries::earlier_flagged(
                &mut connection,
                guild_id,
                job.author_id,
                (channel_id, id),
                since,
            )
            .await?;
            drop(connection);

            let mut seen = HashSet::new();

            for message in found {
                if earlier_flagged.len() >= limits.earlier_flagged as usize {
                    break;
                }

                let place = Some(message.channel_id);
                let author_id = message.author_id;
                let id = message.id;

                if !seen.contains(&id)
                    && self
                        .may_read(settings, &mut looked_up, author_id, place)
                        .await
                {
                    seen.insert(id);
                    earlier_flagged.push((author_id, message.text));
                }
            }
        }

        Ok(Surroundings {
            reply_chain,
            recent,
            earlier_flagged,
            characters: limits.characters as usize,
        })
    }

    /// Whether an author's messages in a channel may be sent to Jev, by their roles now.
    async fn may_read(
        &self,
        settings: &GuildSettings,
        looked_up: &mut HashMap<(UserId, Option<ChannelId>), bool>,
        author_id: UserId,
        channel_id: Option<ChannelId>,
    ) -> bool {
        let key = (author_id, channel_id);
        if let Some(answer) = looked_up.get(&key) {
            return *answer;
        }

        let scanning = &settings.data.detection.content_analysis;
        let is_listed =
            !scanning.include_channels.is_empty() || !scanning.exclude_channels.is_empty();
        let in_scope = channel_id.is_some_and(|id| {
            let scope = self.scope_in(settings.id, id, None);
            scope.channel_verdict(scanning) == Verdict::Scanned
        });
        let answer = (!is_listed || in_scope)
            && (scanning.immune_roles.is_empty() || {
                let member = self
                    .discord
                    .member(settings.id, author_id)
                    .await
                    .map_err(Failure::from);
                let operation = "Could not look up an author's roles.";
                let member = self.or_report("context_member", operation, member);

                member.is_some_and(|member| {
                    let roles = member.as_ref().map(|member| &*member.roles);
                    author_verdict(scanning, Some(roles.unwrap_or_default())) == Verdict::Scanned
                })
            });

        looked_up.insert(key, answer);

        answer
    }
}

// What flows ask about.

/// A message that can be asked about.
#[derive(Clone, Debug)]
pub struct KeptMessage {
    pub id: MessageId,
    pub author_id: UserId,
    pub channel_id: ChannelId,
    pub text: String,
    pub created_at: Timestamp,
    pub reference_id: Option<MessageId>,
}

impl App {
    /// Has Jev asked about a case's messages, and its member's latest.
    pub async fn ask_jev_about(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        action: &Action,
        case: &Case,
    ) -> Result<Outcome, Failure> {
        if !case.is_open() {
            return Ok(Outcome::Skipped("case_closed"));
        }
        if !self.detecting.scans.is_running() || !is_scanning(settings) {
            return Ok(Outcome::Skipped("scanning_off"));
        }

        let detection = &settings.data.detection;
        let asked: Option<AskJev> = serde_json::from_value(action.params.clone()).ok();
        let signal = asked.as_ref().and_then(|asked| {
            let signal = detection.askable_signal(&asked.signal, signal_limit(settings))?;
            Some((signal, asked.messages))
        });
        let Some((signal, limit)) = signal else {
            return Ok(Outcome::Skipped("signal_off"));
        };

        let mut queued = 0;
        for (message, scope) in self
            .askable(settings, case, &custom_kind(&signal.id))
            .await?
        {
            if queued >= limit {
                break;
            }

            let name = format!("{}:ask:{}", message.id, signal.id);
            if !self.open_rescan(settings.id, &name, CLAIM).await
                || !self.take_rescan(settings, message.author_id).await
            {
                continue;
            }

            let job = Job {
                guild_id: settings.id,
                target: Target::Message {
                    id: message.id,
                    channel_id: message.channel_id,
                },
                author_id: message.author_id,
                text: message.text,
                attachment_count: 0,
                observed_at: message.created_at,
                renews: None,
                reply_to: message.reference_id,
                scope,
                values: Object::new(),
                risk: ASKED_RISK,
                enqueued_at: now(),
                is_routed: true,
                read_for: Vec::new(),
                backs_up_images: false,
                is_follow_up: false,
                is_rescan: true,
                may_be_rescanned: false,
                asked: Some(signal.id.clone()),
                screening: Arc::default(),
                progress: Mutex::default(),
            };

            self.enqueue_scan(settings, Arc::new(job));
            queued += 1;
        }

        Ok(match queued {
            0 => Outcome::Skipped("nothing_to_ask"),
            _ => Outcome::Done(None),
        })
    }

    /// Finds the messages a case's question can be about, newest first.
    async fn askable(
        &self,
        settings: &GuildSettings,
        case: &Case,
        kind: &str,
    ) -> Result<Vec<(KeptMessage, Scope)>, Failure> {
        let guild_id = settings.id;
        let since = content_since(settings);

        let mut connection = self.database.get().await?;
        let found = queries::case_messages(&mut connection, guild_id, case.id, since).await?;
        drop(connection);

        let mut candidates: HashMap<_, _> = found
            .into_iter()
            .map(|message| (message.id, message))
            .collect();
        if let Some(id) = case.member_id.as_ref().and_then(|id| id.parse().ok()) {
            let search = AuthorSearch {
                author_ids: &[id],
                channel_ids: &[],
                before_id: None,
                after_id: None,
                limit: ASKED_CANDIDATES,
            };

            for message in self.messages.search_by_author(guild_id, &search).await? {
                let text = message.content.filter(|text| !text.is_empty());
                let Some(text) = text.filter(|_| !message.is_deleted) else {
                    continue;
                };

                if message.created_at >= since {
                    candidates.entry(message.id).or_insert(KeptMessage {
                        id: message.id,
                        author_id: message.author_id,
                        channel_id: message.channel_id,
                        text,
                        created_at: message.created_at,
                        reference_id: message.reference_id,
                    });
                }
            }
        }

        let ids: Vec<_> = candidates.keys().copied().collect();
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut connection = self.database.get().await?;
        let withheld = queries::withheld(&mut connection, guild_id, &ids).await?;
        let found = queries::with_signal(&mut connection, guild_id, &ids, kind).await?;
        drop(connection);

        let mut newest: Vec<_> = candidates.into_values().collect();
        newest.sort_by_key(|message| Reverse(message.created_at));
        let has_immune = !settings
            .data
            .detection
            .content_analysis
            .immune_roles
            .is_empty();

        let mut looked_up = HashMap::new();
        let mut askable = Vec::new();
        for message in newest {
            let id = message.id;
            let author_id = message.author_id;
            let channel_id = message.channel_id;
            if withheld.contains(&id)
                || found.contains(&id)
                || !self.detecting.scans.is_readable(id)
                || !self
                    .may_read(settings, &mut looked_up, author_id, Some(channel_id))
                    .await
            {
                continue;
            }

            let member = if has_immune {
                self.discord.member(guild_id, author_id).await?
            } else {
                None
            };
            let roles = member.map(|member| member.roles.to_vec());
            let scope = self.scope_in(guild_id, channel_id, Some(roles.unwrap_or_default()));
            askable.push((message, scope));
        }

        Ok(askable)
    }
}

// Members' profiles.

/// What of a profile is scanned.
pub struct ProfileReading {
    pub surfaces: Vec<&'static str>,
    /// The hash of all that was read.
    pub key: String,
    /// The hash of each value.
    pub values: Vec<String>,
}

impl App {
    /// Whether anything is asked about the profiles of a server's members.
    pub fn reads_profiles(&self, settings: &GuildSettings) -> bool {
        let scanning = &settings.data.detection.content_analysis;
        self.detecting.scans.is_running()
            && is_scanning(settings)
            && (has_account_signals(settings) || scanning.filter_bypass.enabled)
    }

    pub async fn scan_profile_text(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        (id, roles): (UserId, Vec<RoleId>),
        reading: ProfileReading,
        text: String,
    ) -> Result<(), Failure> {
        if !self.reads_profiles(settings) {
            return Ok(());
        }
        let media = FoundMedia::default();
        self.queue_profile(settings, (id, roles), reading, text, media)
            .await
    }

    /// # Arguments
    ///
    /// * `unread` - How many of the profile's pictures can't be read.
    pub async fn scan_profile_pictures(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        (id, roles): (UserId, Vec<RoleId>),
        reading: ProfileReading,
        urls: Vec<String>,
        unread: usize,
    ) -> Result<(), Failure> {
        // Blocked terms aren't looked for in pictures, so only custom signals read them.
        if !self.reads_profiles(settings) || !has_account_signals(settings) {
            return Ok(());
        }

        match self.media_policy(settings).await {
            // Without an alert channel media is left alone, which each case notes.
            MediaPolicy::Unset => return Ok(()),
            MediaPolicy::Paused => {
                let gap = NewGap {
                    input: "account_images".to_owned(),
                    reason: DetectionGapReason::Unavailable,
                    subject: super::risk::member_subject(id),
                    observed_at: None,
                };
                return self.submit_gaps(settings, vec![gap]).await;
            }
            MediaPolicy::Ready => {}
        }

        let items = urls.into_iter().map(|url| MediaItem {
            url,
            source: "profile",
            size: None,
        });
        let media = FoundMedia {
            items: items.collect(),
            unchecked: unread,
        };

        self.queue_profile(settings, (id, roles), reading, String::new(), media)
            .await
    }

    async fn queue_profile(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        (id, roles): (UserId, Vec<RoleId>),
        reading: ProfileReading,
        text: String,
        media: FoundMedia,
    ) -> Result<(), Failure> {
        // Another process may hear of the same change while shards are handed over.
        let name = format!("account:{id}:{}", reading.key);
        if !self.claim_scan(settings.id, &name, PROFILE_CLAIM).await {
            return Ok(());
        }

        let mut connection = self.database.get().await?;
        let kinds =
            queries::reviewed_profile_kinds(&mut connection, settings.id, id, &reading.key).await?;
        drop(connection);

        let account = &settings.data.detection.account_content;
        let job = Job {
            guild_id: settings.id,
            target: Target::Profile(Profile {
                surfaces: reading.surfaces,
                key: reading.key,
                values: reading.values,
                share: account.scan_share_percent,
                reuses_images: account.reuse_images,
            }),
            author_id: id,
            text,
            attachment_count: media.items.len(),
            observed_at: Timestamp::now(),
            renews: Some((kinds, now())),
            reply_to: None,
            scope: Scope {
                channel_ids: Vec::new(),
                is_chain_broken: false,
                role_ids: Some(roles),
            },
            values: Object::new(),
            risk: PROFILE_RISK,
            enqueued_at: now(),
            is_routed: false,
            read_for: Vec::new(),
            backs_up_images: false,
            is_follow_up: false,
            is_rescan: false,
            may_be_rescanned: false,
            asked: None,
            screening: Arc::default(),
            progress: Mutex::new(Progress {
                media,
                ..Progress::default()
            }),
        };

        self.enqueue_scan(settings, Arc::new(job));

        Ok(())
    }
}

fn has_account_signals(settings: &GuildSettings) -> bool {
    let detection = &settings.data.detection;
    !detection.account_signals(signal_limit(settings)).is_empty()
}

// How hostile a channel is, by OpenAI's scores of some of its messages.

const HOSTILE: [&str; 5] = [
    "harassment",
    "harassment/threatening",
    "hate",
    "hate/threatening",
    "violence",
];

/// Twice the minutes of a day, so the sampler never saves requests for later.
const FULL_DAY_MINUTES: i64 = 2_880;

impl App {
    fn sample_mood_soon(self: &Arc<Self>, job: &Arc<Job>) {
        // A follow-up and a passed-over message taken up again were considered the first time.
        let was_considered = job.is_follow_up || (job.is_rescan && job.renews.is_none());
        if was_considered || job.profile().is_some() {
            return;
        }

        let app = Arc::clone(self);
        let job = Arc::clone(job);
        let operation = "Could not sample a channel's mood.";
        self.in_background(job.guild_id, operation, async move {
            app.sample_mood(&job).await
        });
    }

    async fn sample_mood(self: &Arc<Self>, job: &Job) -> Result<(), Failure> {
        let (Some(id), Some(channel_id)) = (job.message_id(), job.channel_id()) else {
            return Ok(());
        };

        let settings = self.settings.guild(job.guild_id).await?;
        let detection = &settings.data.detection;
        let check = &detection.risk_analysis.hostile_channel;
        if !check.enabled
            || !is_scanning(&settings)
            || !self.hears_risk(&settings, RiskCheck::HostileChannel)
            || job.scope.verdict(&detection.content_analysis) != Verdict::Scanned
        {
            return Ok(());
        }

        // A scan already asked, so the answer costs nothing more.
        let known = lock(&job.screening).moderated.clone();
        let outcome = match known {
            Some(known) => known,
            None => {
                let scans = &self.detecting.scans;
                let can_ask = scans.judges.openai.is_some() && !job.text.is_empty();
                if !can_ask
                    || job.withheld().is_some()
                    || !scans.is_readable(id)
                    || !lock(&scans.mood).take(job.guild_id, channel_id, check.samples_per_minute)
                    || !self.take_mood_request().await
                    // Asking for the share took a moment, in which the message may have gone.
                    || !scans.is_readable(id)
                {
                    return Ok(());
                }
                let Some(outcome) = self.moderate_text(&job.text).await else {
                    return Ok(());
                };

                if screen_text(Some(&outcome)) == Screen::Flagged {
                    job.withhold(Withheld::SexualMinors);
                    self.forget_withheld(job);
                }

                outcome
            }
        };

        if let Ok(found) = outcome {
            let scores = HOSTILE
                .iter()
                .filter_map(|category| found.scores.get(*category));
            let score = scores.copied().fold(0.0, f64::max);
            self.mood_sampled(&settings, channel_id, score);
        }

        Ok(())
    }

    /// Takes one of the requests all servers share for this each minute.
    async fn take_mood_request(&self) -> bool {
        let share = self.detecting.instance.sentiment.requests_per_minute;
        if share <= 0 {
            return false;
        }

        let key = format!("repaint:detection:sentiment:{}", now() / MINUTE);
        let used = self.count_key(key, 2 * MINUTE).await;
        let used = self.or_report(
            "sentiment_limit",
            "Could not count a sampled request.",
            used,
        );

        used.is_some_and(|used| used <= share)
    }
}

impl Mood {
    /// Takes one of a server's requests of this minute for a message, if it's picked.
    fn take(&mut self, guild_id: GuildId, channel_id: ChannelId, per_minute: i64) -> bool {
        let now = now();
        if now < self.paused_until {
            return false;
        }

        let rating = Rating {
            risk: 0.5,
            ..Rating::default()
        };
        let budget = Budget {
            per_minute: per_minute as f64,
            per_day: (per_minute * FULL_DAY_MINUTES) as f64,
        };
        let chance = random();
        let is_picked = self
            .sampler
            .pick(guild_id, channel_id, &rating, budget, now, chance);
        let minute = now / MINUTE;
        let taken = self.taken.entry(guild_id, || (minute, 0));
        if taken.0 != minute {
            *taken = (minute, 0);
        }

        if !is_picked || taken.1 >= per_minute {
            return false;
        }

        taken.1 += 1;

        true
    }
}

impl App {
    pub fn scope_of(&self, message: &IncomingMessage) -> Scope {
        // A webhook is no member, so it has no roles to be immune by.
        let member = message.member.as_ref().map(|member| member.roles.to_vec());
        let role_ids = member.or_else(|| message.webhook_id.map(|_| Vec::new()));
        self.scope_in(message.guild_id, message.channel_id, role_ids)
    }

    /// Describes what someone with some roles says in a channel.
    pub fn scope_in(
        &self,
        guild_id: GuildId,
        channel_id: ChannelId,
        role_ids: Option<Vec<RoleId>>,
    ) -> Scope {
        let parent = |id: &ChannelId| self.cache.channel(guild_id, *id)?.parent_id;
        let chain = iter::successors(Some(channel_id), parent);
        let channel_ids: Vec<_> = chain.take(3).collect();
        let last = channel_ids.last().copied().unwrap_or(channel_id);

        Scope {
            is_chain_broken: channel_ids.len() < 3 && self.cache.channel(guild_id, last).is_none(),
            channel_ids,
            role_ids,
        }
    }
}

mod queries {
    use std::collections::{HashMap, HashSet};

    use diesel::{
        ExpressionMethods, OptionalExtension, QueryDsl, QueryResult, QueryableByName,
        dsl::sql,
        sql_query,
        sql_types::{BigInt, Bool, Integer, Jsonb, Nullable, Text, Timestamptz},
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::tables::{
        DetectionSubjectType, detection_scan_budget, detection_signal, detection_token_budget,
    };
    use serde_json::Value;

    use super::{KeptMessage, ReviewedCase, as_time};
    use crate::lib::utils::{ChannelId, GuildId, MessageId, UserId};

    /// The most signals looked through for earlier messages.
    const MAX_SIGNALS: i64 = 50;
    const MAX_REVIEWED: i64 = 20_000;

    #[derive(QueryableByName)]
    struct Count {
        #[diesel(sql_type = Integer)]
        count: i32,
    }

    /// Takes one of a day's scans, and returns how many are used now.
    pub async fn take_scan(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        day: &str,
        limit: i64,
        profile_limit: Option<i64>,
    ) -> QueryResult<Option<i32>> {
        if limit <= 0 || profile_limit == Some(0) {
            return Ok(None);
        }

        let taken = sql_query(
            r#"INSERT INTO "DetectionScanBudget" AS budget (guild_id, day, scans, account_scans)
                VALUES ($1, $2, 1, $3)
                ON CONFLICT (guild_id, day) DO UPDATE SET scans = budget.scans + 1,
                    account_scans = budget.account_scans + $3
                WHERE budget.scans < $4 AND ($5 IS NULL OR budget.account_scans < $5)
                RETURNING scans AS count"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Text, _>(day)
        .bind::<Integer, _>(i32::from(profile_limit.is_some()))
        .bind::<BigInt, _>(limit)
        .bind::<Nullable<BigInt>, _>(profile_limit)
        .get_result::<Count>(connection)
        .await
        .optional()?;

        Ok(taken.map(|taken| taken.count))
    }

    pub async fn return_scan(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        day: &str,
        is_profile: bool,
    ) -> QueryResult<usize> {
        sql_query(
            r#"UPDATE "DetectionScanBudget" SET scans = scans - 1,
                    account_scans = greatest(0, account_scans - $3)
                WHERE guild_id = $1 AND day = $2 AND scans > 0"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Text, _>(day)
        .bind::<Integer, _>(i32::from(is_profile))
        .execute(connection)
        .await
    }

    /// Gets how many scans a server used in a day.
    pub async fn day(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        day: &str,
    ) -> QueryResult<i32> {
        let scans = detection_scan_budget::table
            .find((guild_id.to_string(), day))
            .select(detection_scan_budget::scans)
            .first(connection)
            .await
            .optional()?;
        Ok(scans.unwrap_or_default())
    }

    /// Gets how many tokens and scans a server used in a month.
    pub async fn month(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        month: &str,
    ) -> QueryResult<(i32, i32)> {
        use detection_token_budget::{scans, table, tokens};

        let used = table
            .find((guild_id.to_string(), month))
            .select((tokens, scans))
            .first(connection)
            .await
            .optional()?;

        Ok(used.unwrap_or_default())
    }

    /// Adds a scan's tokens, and returns how many the month has now.
    pub async fn add_tokens(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        month: &str,
        tokens: i32,
    ) -> QueryResult<i32> {
        let total: Count = sql_query(
            r#"INSERT INTO "DetectionTokenBudget" AS budget (guild_id, month, tokens, scans)
                VALUES ($1, $2, $3, 1)
                ON CONFLICT (guild_id, month) DO UPDATE SET tokens = budget.tokens + $3,
                    scans = budget.scans + 1
                RETURNING tokens AS count"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Text, _>(month)
        .bind::<Integer, _>(tokens)
        .get_result(connection)
        .await?;

        Ok(total.count)
    }

    /// Whether a server wasn't told yet how much of a month's tokens is used.
    pub async fn claim_notice(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        month: &str,
        share: i32,
    ) -> QueryResult<bool> {
        use detection_token_budget::{notified, table};

        let budget = table.find((guild_id.to_string(), month));
        let claimed = diesel::update(budget.filter(notified.lt(share)))
            .set(notified.eq(share))
            .execute(connection)
            .await?;
        Ok(claimed > 0)
    }

    pub async fn delete_budgets(
        connection: &mut AsyncPgConnection,
        day: &str,
        month: &str,
    ) -> QueryResult<()> {
        diesel::delete(detection_scan_budget::table.filter(detection_scan_budget::day.lt(day)))
            .execute(connection)
            .await?;
        let months = detection_token_budget::table.filter(detection_token_budget::month.lt(month));
        diesel::delete(months).execute(connection).await?;
        Ok(())
    }

    fn read_text(content: &Value) -> Option<String> {
        let text = content["text"].as_str().filter(|text| !text.is_empty());
        text.map(str::to_owned)
    }

    fn texts(ids: &[MessageId]) -> Vec<String> {
        ids.iter().map(MessageId::to_string).collect()
    }

    #[derive(QueryableByName)]
    struct Flagged {
        #[diesel(sql_type = Text)]
        subject_id: String,
        #[diesel(sql_type = Nullable<Text>)]
        member_id: Option<String>,
        #[diesel(sql_type = Nullable<Text>)]
        channel_id: Option<String>,
        #[diesel(sql_type = Jsonb)]
        content: Value,
        #[diesel(sql_type = Timestamptz)]
        observed_at: Timestamp,
    }

    /// Reads flagged messages that still have their text.
    fn read_flagged(rows: Vec<Flagged>) -> Vec<KeptMessage> {
        let rows = rows.into_iter().filter_map(|row| {
            Some(KeptMessage {
                id: row.subject_id.parse().ok()?,
                author_id: row.member_id?.parse().ok()?,
                channel_id: row.channel_id?.parse().ok()?,
                text: read_text(&row.content)?,
                created_at: row.observed_at,
                reference_id: None,
            })
        });

        rows.collect()
    }

    /// Gets flagged messages by a member or from a channel, newest first. One that was a false
    /// positive in any case is left out.
    pub async fn earlier_flagged(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        member_id: UserId,
        (channel_id, except): (ChannelId, MessageId),
        since: Timestamp,
    ) -> QueryResult<Vec<KeptMessage>> {
        let rows = sql_query(
            r#"SELECT subject_id, member_id, channel_id, content, observed_at
                FROM "DetectionSignal" signal
                WHERE guild_id = $1 AND source = 'Content' AND subject_type = 'Message'
                    AND subject_id <> $2 AND content IS NOT NULL AND observed_at >= $3
                    AND (member_id = $4 OR channel_id = $5)
                    AND NOT EXISTS (SELECT 1 FROM "DetectionSignal" other
                        JOIN "DetectionCaseSignal" link
                            ON link.guild_id = other.guild_id AND link.signal_id = other.id
                        JOIN "DetectionCase" found
                            ON found.guild_id = link.guild_id AND found.id = link.case_id
                        WHERE other.guild_id = signal.guild_id
                            AND other.subject_id = signal.subject_id
                            AND found.status = 'Dismissed')
                ORDER BY observed_at DESC, id DESC LIMIT $6"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Text, _>(except.to_string())
        .bind::<Timestamptz, _>(since)
        .bind::<Text, _>(member_id.to_string())
        .bind::<Text, _>(channel_id.to_string())
        .bind::<BigInt, _>(MAX_SIGNALS)
        .load(connection)
        .await?;

        Ok(read_flagged(rows))
    }

    /// Gets a case's messages, newest first.
    pub async fn case_messages(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        case_id: i32,
        since: Timestamp,
    ) -> QueryResult<Vec<KeptMessage>> {
        let rows = sql_query(
            r#"SELECT subject_id, member_id, channel_id, content, observed_at
                FROM "DetectionCaseSignal" link
                JOIN "DetectionSignal" signal
                    ON signal.guild_id = link.guild_id AND signal.id = link.signal_id
                WHERE link.guild_id = $1 AND link.case_id = $2 AND subject_type = 'Message'
                    AND content IS NOT NULL AND content_removed_at IS NULL AND observed_at >= $3
                ORDER BY observed_at DESC LIMIT $4"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Integer, _>(case_id)
        .bind::<Timestamptz, _>(since)
        .bind::<BigInt, _>(MAX_SIGNALS)
        .load(connection)
        .await?;

        Ok(read_flagged(rows))
    }

    fn read_ids(ids: Vec<String>) -> HashSet<MessageId> {
        ids.iter().filter_map(|id| id.parse().ok()).collect()
    }

    /// Picks the messages whose text is withheld.
    pub async fn withheld(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        ids: &[MessageId],
    ) -> QueryResult<HashSet<MessageId>> {
        let is_withheld = sql::<Bool>(r#""evidence"->>'withheld' IS NOT NULL"#);
        let found = detection_signal::table
            .filter(detection_signal::guild_id.eq(guild_id.to_string()))
            .filter(detection_signal::subject_type.eq(DetectionSubjectType::Message))
            .filter(detection_signal::subject_id.eq_any(texts(ids)))
            .filter(is_withheld)
            .select(detection_signal::subject_id)
            .load(connection)
            .await?;

        Ok(read_ids(found))
    }

    /// Picks the messages that have a kind of signal.
    pub async fn with_signal(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        ids: &[MessageId],
        kind: &str,
    ) -> QueryResult<HashSet<MessageId>> {
        let found = detection_signal::table
            .filter(detection_signal::guild_id.eq(guild_id.to_string()))
            .filter(detection_signal::subject_type.eq(DetectionSubjectType::Message))
            .filter(detection_signal::subject_id.eq_any(texts(ids)))
            .filter(detection_signal::kind.eq(kind))
            .select(detection_signal::subject_id)
            .load(connection)
            .await?;

        Ok(read_ids(found))
    }

    #[derive(QueryableByName)]
    struct Kind {
        #[diesel(sql_type = Text)]
        kind: String,
    }

    /// Finds kinds of content signals whose cases were all let go. Those count again when they're
    /// found once more.
    ///
    /// # Arguments
    ///
    /// * `about` - Which signals, as SQL where `$2` and `$3` are texts.
    async fn let_go(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        about: &str,
        (first, second): (String, String),
    ) -> QueryResult<Vec<String>> {
        let kinds: Vec<Kind> = sql_query(format!(
            r#"SELECT signal.kind FROM "DetectionSignal" signal
                JOIN "DetectionCaseSignal" link
                    ON link.guild_id = signal.guild_id AND link.signal_id = signal.id
                JOIN "DetectionCase" found
                    ON found.guild_id = link.guild_id AND found.id = link.case_id
                WHERE signal.guild_id = $1 AND signal.source = 'Content' AND {about}
                GROUP BY signal.kind
                HAVING bool_and(found.status IN ('Dismissed', 'Expired')
                        OR coalesce(found.close_reason = 'Routed', false))
                    AND bool_or(found.status IN ('Dismissed', 'Expired'))"#
        ))
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Text, _>(first)
        .bind::<Text, _>(second)
        .load(connection)
        .await?;

        Ok(kinds.into_iter().map(|found| found.kind).collect())
    }

    pub async fn reviewed_kinds(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        id: MessageId,
    ) -> QueryResult<Vec<String>> {
        let about = r#"signal.subject_type::text = $2 AND signal.subject_id = $3"#;
        let values = ("Message".to_owned(), id.to_string());
        let_go(connection, guild_id, about, values).await
    }

    pub async fn reviewed_profile_kinds(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        member_id: UserId,
        key: &str,
    ) -> QueryResult<Vec<String>> {
        let about = "signal.member_id = $2 AND starts_with(signal.idempotency_key, $3)";
        let values = (member_id.to_string(), format!("account:{member_id}:{key}:"));
        let_go(connection, guild_id, about, values).await
    }

    #[derive(QueryableByName)]
    struct Reviewed {
        #[diesel(sql_type = Integer)]
        id: i32,
        #[diesel(sql_type = Nullable<Text>)]
        member_id: Option<String>,
        #[diesel(sql_type = Bool)]
        is_confirmed: bool,
        #[diesel(sql_type = Timestamptz)]
        closed_at: Timestamp,
        #[diesel(sql_type = Nullable<Text>)]
        channel_id: Option<String>,
    }

    /// Gets the cases that were confirmed or dismissed since a time, with the channels of what
    /// was flagged in them.
    pub async fn reviewed(
        connection: &mut AsyncPgConnection,
        guild_id: GuildId,
        since: i64,
    ) -> QueryResult<Vec<ReviewedCase>> {
        let rows: Vec<Reviewed> = sql_query(
            r#"SELECT DISTINCT found.id, found.member_id, found.status = 'Confirmed' AS is_confirmed,
                    found.closed_at, signal.channel_id
                FROM "DetectionCase" found
                LEFT JOIN "DetectionCaseSignal" link
                    ON link.guild_id = found.guild_id AND link.case_id = found.id
                LEFT JOIN "DetectionSignal" signal
                    ON signal.guild_id = link.guild_id AND signal.id = link.signal_id
                        AND signal.source = 'Content'
                WHERE found.guild_id = $1 AND found.status IN ('Confirmed', 'Dismissed')
                    AND found.closed_at > $2
                ORDER BY found.closed_at DESC LIMIT $3"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Timestamptz, _>(as_time(since))
        .bind::<BigInt, _>(MAX_REVIEWED)
        .load(connection)
        .await?;

        let mut cases: HashMap<i32, ReviewedCase> = HashMap::new();
        for row in rows {
            let case = cases.entry(row.id).or_insert_with(|| ReviewedCase {
                member_id: row.member_id.and_then(|id| id.parse().ok()),
                is_confirmed: row.is_confirmed,
                closed_at: row.closed_at.as_millisecond(),
                channel_ids: HashSet::new(),
            });
            let channel_id = row.channel_id.and_then(|id| id.parse::<ChannelId>().ok());
            case.channel_ids.extend(channel_id);
        }

        Ok(cases.into_values().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_conditions_only_with_what_is_known() {
        let values = object!({ "channel.id": "5" });
        assert_eq!(holds("", &values), Some(true));
        assert_eq!(holds("channel.id == \"5\"", &values), Some(true));
        assert_eq!(holds("channel.id == \"6\"", &values), Some(false));
        assert_eq!(holds("channel.category_id == \"6\"", &values), None);
    }

    #[test]
    fn watches_members_with_confirmed_cases() {
        let case = |member: u64, is_confirmed, channel: u64, days_ago: i64| ReviewedCase {
            member_id: Some(UserId::new(member)),
            is_confirmed,
            closed_at: -days_ago * 86_400_000,
            channel_ids: HashSet::from([ChannelId::new(channel)]),
        };

        let cases = [
            case(1, true, 1, 0),
            case(1, true, 1, 7),
            case(2, false, 2, 0),
        ];
        let verdicts = Verdicts::of(&cases, 7.0 * 86_400_000.0, 0);
        let one = UserId::new(1);
        let two = UserId::new(2);
        assert!(verdicts.is_priority(one, ChannelId::new(1), 1.5));
        assert!(!verdicts.is_priority(one, ChannelId::new(1), 1.6));

        // A quarter of what was flagged there was nothing, so it takes more.
        assert!((verdicts.false_share(ChannelId::new(2)) - 0.25).abs() < 1e-9);
        assert!(!verdicts.is_priority(one, ChannelId::new(2), 1.5));
        assert!(!verdicts.is_priority(two, ChannelId::new(2), 0.5));
    }

    #[test]
    fn starts_budgets_over_each_month() {
        let resets = |now: &str| budget_resets_at(now.parse().unwrap());
        let january: Timestamp = "2027-01-01T00:00:00Z".parse().unwrap();
        assert_eq!(resets("2026-12-31T23:59:59Z"), january.as_second());
        assert_eq!(resets("2026-12-01T00:00:00Z"), january.as_second());
    }
}
