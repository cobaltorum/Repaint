//! Checks on who joins: young accounts, waves of joins, people like someone who was banned, those
//! back soon after a kick, and accounts that belong to someone else here.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, OptionalExtension, QueryDsl, QueryResult,
    SelectableHelper, dsl::count_star,
};
use diesel_async::RunQueryDsl;
use jiff::{Timestamp, ToSpan};
use regex_automata::meta::Regex;
use repaint_config::{
    detection::{AltPattern, RiskAnalysis, RiskCheck, SubjectKind},
    tiers::Limit,
};
use repaint_database::{
    CountedTable, next_id,
    tables::{DetectionDepartureKind, detection_account_link, detection_departure},
};
use repaint_text::{MatchOptions, Pattern, PatternCaptures, trim};
use serde_json::{Value, json};
use std::sync::LazyLock;
use tokio::sync::Semaphore;
use unicode_normalization::UnicodeNormalization;

use super::{
    NewSignal,
    cases::{Work, json_bytes},
    risk::{is_word, member_subject, risk_key},
    scanning::Scope,
};
use crate::{
    app::App,
    lib::{
        cache::{Member, User},
        error_log::{Problem, Report},
        handling::{Failure, IncomingMessage},
        settings::GuildSettings,
        utils::{
            Bounded, ChannelId, GuildId, MessageId, Remembered, UserId, created_at, cut, lock,
        },
    },
};

const DAY: i64 = 86_400_000;

/// The most joins that count toward a wave.
const MAX_JOINS: usize = 1_000;

const MAX_SERVERS: usize = 10_000;

/// How long a server's banned names are remembered, and for how many servers.
const BANNED_REMEMBERED: Duration = Duration::from_secs(5 * 60);
const MAX_BANNED_LISTS: usize = 1_000;

/// The most banned accounts a name is compared with.
const MAX_COMPARED_BANS: i64 = 500;

/// How long it's remembered whether someone is banned.
const BAN_REMEMBERED: Duration = Duration::from_secs(60);
const MAX_BANS: usize = 10_000;

/// How long an avatar's fingerprint is remembered. The same avatar always has the same.
const PRINT_REMEMBERED: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_PRINTS: usize = 5_000;

/// How long reading one avatar can take.
const PRINT_PATIENCE: Duration = Duration::from_secs(5);

/// How much of a name is compared.
const MAX_LETTERS: usize = 64;

const COMPARE_AVATAR: &str = "Compare a member's avatar.";

/// Work that only so much of runs and waits at once.
struct Queue {
    running: Semaphore,
    /// Room to run or wait.
    room: Semaphore,
}

impl Queue {
    fn new(running: usize, waiting: usize) -> Self {
        Self {
            running: Semaphore::new(running),
            room: Semaphore::new(running + waiting),
        }
    }
}

/// What's remembered about who came and went.
pub struct Joining {
    waves: Mutex<Bounded<GuildId, VecDeque<i64>>>,
    banned: Remembered<GuildId, Arc<Vec<BannedAccount>>>,
    bans: Remembered<(GuildId, UserId), bool>,
    /// By the avatar's hash.
    prints: Remembered<String, Option<u64>>,
    join_prints: Arc<Queue>,
    ban_prints: Arc<Queue>,
}

impl Default for Joining {
    fn default() -> Self {
        Self {
            waves: Mutex::new(Bounded::new(MAX_SERVERS)),
            banned: Remembered::new(MAX_BANNED_LISTS, BANNED_REMEMBERED),
            bans: Remembered::new(MAX_BANS, BAN_REMEMBERED),
            prints: Remembered::new(MAX_PRINTS, PRINT_REMEMBERED),
            join_prints: Arc::new(Queue::new(4, 200)),
            ban_prints: Arc::new(Queue::new(2, 1_000)),
        }
    }
}

// Comparing names and avatars.

/// A name as names are compared: its letters, and how often each pair of them is in it.
#[derive(Debug)]
struct PreparedName {
    letters: Vec<u16>,
    pairs: HashMap<(u16, u16), usize>,
}

fn prepare_name(name: &str) -> PreparedName {
    let letters: String = cut(name, MAX_LETTERS)
        .to_lowercase()
        .nfkd()
        .filter(|letter| is_word(*letter))
        .collect();
    let letters: Vec<u16> = letters.encode_utf16().take(MAX_LETTERS).collect();
    let mut pairs = HashMap::new();
    for pair in letters.windows(2) {
        *pairs.entry((pair[0], pair[1])).or_default() += 1;
    }

    PreparedName { letters, pairs }
}

/// How alike two names are, from 0 to 1, by the pairs of letters they share.
fn name_likeness(first: &PreparedName, second: &PreparedName) -> f64 {
    if first.letters.len() < 2 || second.letters.len() < 2 {
        return 0.0;
    }
    if first.letters == second.letters {
        return 1.0;
    }

    let shared = first.pairs.iter().map(|(pair, count)| {
        let other = second.pairs.get(pair);
        other.map_or(0, |other| *count.min(other))
    });
    let pairs = first.letters.len() + second.letters.len() - 2;

    (2 * shared.sum::<usize>()) as f64 / pairs as f64
}

/// How alike two avatars' fingerprints are, from 0 to 1.
fn print_likeness(first: u64, second: u64) -> f64 {
    1.0 - f64::from((first ^ second).count_ones()) / 64.0
}

/// Someone who was banned lately.
struct BannedAccount {
    id: UserId,
    names: Vec<PreparedName>,
    avatar: Option<String>,
    print: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Exit {
    Kick,
    Unban,
}

fn percent(part: f64) -> i64 {
    (part * 100.0).round() as i64
}

fn member_signal(
    check: RiskCheck,
    id: UserId,
    risks: &RiskAnalysis,
    now: i64,
    evidence: Value,
) -> NewSignal {
    NewSignal {
        evidence,
        idempotency_key: Some(risk_key(check, id, risks, now)),
        ..NewSignal::new(check.kind(), member_subject(id), 1.0)
    }
}

/// Finds the banned account whose name is most like a member's.
fn banned_name_signal(
    member: &Member,
    banned: &[BannedAccount],
    risks: &RiskAnalysis,
    now: i64,
) -> Option<NewSignal> {
    let user = &member.user;
    let names = [
        Some(&user.username),
        user.global_name.as_ref(),
        member.nick.as_ref(),
    ];
    let names: Vec<_> = names
        .into_iter()
        .flatten()
        .filter(|name| !name.is_empty())
        .map(|name| prepare_name(name))
        .collect();

    let mut best: Option<(&BannedAccount, f64)> = None;
    for account in banned.iter().filter(|account| account.id != user.id) {
        for name in &names {
            for other in &account.names {
                let likeness = name_likeness(name, other);
                if best.is_none_or(|(_, most)| likeness > most) {
                    best = Some((account, likeness));
                }
            }
        }
    }

    let (account, likeness) =
        best.filter(|(_, likeness)| likeness * 100.0 >= risks.banned_name.alike_percent as f64)?;
    let mut evidence = json!({ "alike_percent": percent(likeness) });
    if user.avatar.is_some() && user.avatar.as_deref() == account.avatar.as_deref() {
        evidence["same_avatar"] = true.into();
    }

    Some(NewSignal {
        confidence: likeness,
        related: vec![(SubjectKind::Member, account.id.to_string())],
        ..member_signal(RiskCheck::BannedName, user.id, risks, now, evidence)
    })
}

/// Finds the banned account whose avatar is most like a member's.
fn banned_avatar_signal(
    user: &User,
    banned: &[BannedAccount],
    risks: &RiskAnalysis,
    now: i64,
    print: Option<u64>,
) -> Option<NewSignal> {
    let avatar = user.avatar.as_deref()?;
    let mut best: Option<(&BannedAccount, f64, bool)> = None;
    for account in banned.iter().filter(|account| account.id != user.id) {
        let is_same = account.avatar.as_deref() == Some(avatar);
        let likeness = match (print, account.print) {
            _ if is_same => 1.0,
            (Some(print), Some(other)) => print_likeness(print, other),
            _ => 0.0,
        };
        if best.is_none_or(|(_, most, _)| likeness > most) {
            best = Some((account, likeness, is_same));
        }
    }

    let check = &risks.banned_name;
    let (account, likeness, is_same) =
        best.filter(|(_, likeness, _)| likeness * 100.0 >= check.avatar_alike_percent as f64)?;
    let mut evidence = json!({ "avatar_alike_percent": percent(likeness) });
    if is_same {
        evidence["same_avatar"] = true.into();
    }

    let signal = member_signal(RiskCheck::BannedName, user.id, risks, now, evidence);

    Some(NewSignal {
        confidence: check.avatar_alone_percent as f64 / 100.0,
        related: vec![(SubjectKind::Member, account.id.to_string())],
        // Its own key, so names found alike later are still told of.
        idempotency_key: signal.idempotency_key.map(|key| key + ":avatar"),
        ..signal
    })
}

impl App {
    /// Counts a join.
    ///
    /// # Returns
    ///
    /// A signal when many are joining.
    fn count_join(&self, settings: &GuildSettings, now: i64) -> Option<NewSignal> {
        let risks = &settings.data.detection.risk_analysis;
        let check = &risks.join_wave;
        let mut waves = lock(&self.detecting.joining.waves);
        if !check.enabled {
            waves.remove(&settings.id);
            return None;
        }

        let joins = waves.entry(settings.id, VecDeque::new);
        joins.retain(|at| *at > now - check.within_seconds * 1_000);
        joins.push_back(now);

        if joins.len() > MAX_JOINS {
            joins.pop_front();
        }

        if (joins.len() as i64) < check.joins {
            return None;
        }

        let subject = repaint_config::detection::Subject {
            kind: SubjectKind::Server,
            id: settings.id.to_string(),
            member_id: None,
        };
        let kind = RiskCheck::JoinWave;

        Some(NewSignal {
            evidence: json!({ "joins": joins.len(), "seconds": check.within_seconds }),
            idempotency_key: Some(risk_key(kind, settings.id, risks, now)),
            ..NewSignal::new(kind.kind(), subject, 1.0)
        })
    }

    /// Checks a new member, without anything waiting for it.
    pub fn member_joined(self: &Arc<Self>, guild_id: GuildId, member: &Arc<Member>) {
        let app = Arc::clone(self);
        let own = Arc::clone(member);
        self.in_background(guild_id, "Check a joiner for risk.", async move {
            let settings = app.settings.guild(guild_id).await?;
            app.check_join_risk(&settings, &own).await
        });
        let app = Arc::clone(self);
        let id = member.id();
        self.in_background(guild_id, "Check a joiner's linked accounts.", async move {
            let settings = app.settings.guild(guild_id).await?;
            app.check_joiner_links(&settings, id).await
        });
    }

    /// Checks a member who changed, without anything waiting for it.
    pub fn member_updated(
        self: &Arc<Self>,
        guild_id: GuildId,
        before: Option<&Arc<Member>>,
        member: &Arc<Member>,
    ) {
        let is_renamed = before.is_none_or(|before| {
            before.nick != member.nick
                || before.user.username != member.user.username
                || before.user.global_name != member.user.global_name
        });
        if !is_renamed || member.user.bot {
            return;
        }

        let app = Arc::clone(self);
        let member = Arc::clone(member);
        self.in_background(guild_id, "Check a renamed member for risk.", async move {
            let settings = app.settings.guild(guild_id).await?;
            app.check_rename_risk(&settings, &member).await
        });
    }

    /// Notes a ban for later joins, and checks who's linked to them.
    pub fn ban_noticed(self: &Arc<Self>, settings: &Arc<GuildSettings>, user: &User) {
        self.remember_ban(settings.id, user.id, true);
        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        let banned = user.clone();
        self.in_background(settings.id, "Note a ban.", async move {
            app.note_ban(&own, &banned).await
        });

        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        let id = user.id;
        self.in_background(settings.id, "Check a banned account's links.", async move {
            app.check_banned_links(&own, id).await
        });
    }

    /// Checks a member who joined for risk.
    pub async fn check_join_risk(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member: &Arc<Member>,
    ) -> Result<(), Failure> {
        let detection = &settings.data.detection;
        if !detection.enabled || member.user.bot {
            return Ok(());
        }

        let risks = &detection.risk_analysis;
        let id = member.id();
        let now = Timestamp::now().as_millisecond();
        let wave = self.count_join(settings, now);
        let banned = async {
            if self.hears_risk(settings, RiskCheck::BannedName) {
                self.banned_accounts(settings.id).await
            } else {
                Ok(Arc::default())
            }
        };

        let exit = async {
            if self.hears_risk(settings, RiskCheck::QuickReturn) {
                self.last_exit(settings.id, id).await
            } else {
                Ok(None)
            }
        };

        let (banned, exit) = tokio::try_join!(banned, exit)?;

        let mut found = Vec::new();
        let age = now - created_at(id);
        let young = &risks.young_account;
        if young.enabled && age < young.younger_than_days * DAY {
            let evidence = json!({ "age_days": (age / DAY).max(0) });
            let check = RiskCheck::YoungAccount;
            found.push(member_signal(check, id, risks, now, evidence));
        }

        let alike = risks
            .banned_name
            .enabled
            .then(|| banned_name_signal(member, &banned, risks, now));
        match alike.flatten() {
            Some(signal) => found.push(signal),
            None => self.compare_avatar_soon(settings, member, &banned),
        }

        if let Some((exit, at)) = exit.filter(|_| risks.quick_return.enabled)
            && now - at <= risks.quick_return.within_days * DAY
        {
            let after = match exit {
                Exit::Kick => "kick",
                Exit::Unban => "unban",
            };
            let evidence = json!({ "after": after, "days": ((now - at) / DAY).max(0) });
            let check = RiskCheck::QuickReturn;
            found.push(member_signal(check, id, risks, now, evidence));
        }

        found.extend(wave);

        self.send_risks(settings, found).await
    }

    /// Checks a member whose name changed.
    pub async fn check_rename_risk(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member: &Member,
    ) -> Result<(), Failure> {
        if member.user.bot || !self.hears_risk(settings, RiskCheck::BannedName) {
            return Ok(());
        }
        let banned = self.banned_accounts(settings.id).await?;
        let risks = &settings.data.detection.risk_analysis;
        let now = Timestamp::now().as_millisecond();
        let found = banned_name_signal(member, &banned, risks, now);
        self.send_risks(settings, found.into_iter().collect()).await
    }

    /// Compares a new member's avatar with banned members', when there's anything to compare.
    fn compare_avatar_soon(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member: &Arc<Member>,
        banned: &[BannedAccount],
    ) {
        let check = &settings.data.detection.risk_analysis.banned_name;
        let avatar = member.user.avatar.as_deref();
        let is_comparable = |account: &BannedAccount| {
            account.print.is_some() || account.avatar.as_deref() == avatar
        };
        if !check.compare_avatars || avatar.is_none() || !banned.iter().any(is_comparable) {
            return;
        }

        let queue = Arc::clone(&self.detecting.joining.join_prints);
        let app = Arc::clone(self);
        let member = Arc::clone(member);
        let id = settings.id;
        self.in_background(id, "Compare a joiner's avatar.", async move {
            let Ok(_room) = queue.room.try_acquire() else {
                app.report_unread_avatar(id);
                return Ok(());
            };
            let _turn = queue.running.acquire().await;
            app.compare_avatar(id, &member).await
        });
    }

    async fn compare_avatar(
        self: &Arc<Self>,
        guild_id: GuildId,
        member: &Member,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let risks = &settings.data.detection.risk_analysis;
        let is_on = self.hears_risk(&settings, RiskCheck::BannedName);
        if !is_on || !risks.banned_name.compare_avatars {
            return Ok(());
        }

        let banned = self.banned_accounts(guild_id).await?;
        let now = Timestamp::now().as_millisecond();
        let mut found = banned_avatar_signal(&member.user, &banned, risks, now, None);
        if found.is_none()
            && let Some(avatar) = &member.user.avatar
            && banned.iter().any(|account| account.print.is_some())
        {
            let print = self.print_avatar(&settings, member.id(), avatar).await;
            found = banned_avatar_signal(&member.user, &banned, risks, now, print);
        }

        self.send_risks(&settings, found.into_iter().collect())
            .await
    }

    /// Gets an avatar's fingerprint. Like any media, it's only read while there's an alert channel.
    async fn print_avatar(
        &self,
        settings: &GuildSettings,
        id: UserId,
        avatar: &str,
    ) -> Option<u64> {
        let saved = settings.data.detection.alerts.webhook.as_ref()?;
        let channel = self.check_alert_channel(settings.id, saved, false).await;
        if channel.is_err() {
            self.report_paused_alerts(settings, COMPARE_AVATAR);
            return None;
        }

        let max_bytes = self.detecting.instance.media.max_bytes as u64;
        let print = self.detecting.joining.prints.get(avatar.to_owned(), async {
            let url = avatar_url(id, avatar);
            let print = self.media.print(url, max_bytes, PRINT_PATIENCE).await?;
            Ok::<_, Failure>(print.as_deref().and_then(read_print))
        });

        print.await.unwrap_or_else(|_| {
            self.report_unread_avatar(settings.id);
            None
        })
    }

    fn report_unread_avatar(&self, guild_id: GuildId) {
        let problem = Problem::DetectionAvatarCheck;
        self.errors
            .record(Report::new(guild_id, problem, COMPARE_AVATAR));
    }

    /// Notes that something needs the alert channel, which can't be used right now.
    pub fn report_paused_alerts(&self, settings: &GuildSettings, operation: &str) {
        let webhook = settings.data.detection.alerts.webhook.as_ref();
        let channel_id = webhook.and_then(|webhook| webhook.channel_id.parse().ok());
        self.errors.record(Report {
            channel_id,
            ..Report::new(settings.id, Problem::DetectionAlertChannel, operation)
        });
    }
}

fn avatar_url(id: UserId, avatar: &str) -> String {
    format!("https://cdn.discordapp.com/avatars/{id}/{avatar}.png?size=128")
}

fn read_print(print: &str) -> Option<u64> {
    u64::from_str_radix(print, 16).ok()
}

// Who was banned, let back or kicked lately.

/// What a row counts as in the storage, besides names.
const DEPARTURE_BYTES: i32 = 256;
const PRINT_BYTES: i32 = 16;

impl Work<'_> {
    async fn forget_departures(
        &mut self,
        id: UserId,
        kinds: &[DetectionDepartureKind],
    ) -> QueryResult<()> {
        let sizes: Vec<i32> = diesel::delete(detection_departure::table)
            .filter(detection_departure::guild_id.eq(&self.context.guild_id))
            .filter(detection_departure::user_id.eq(id.to_string()))
            .filter(detection_departure::kind.eq_any(kinds))
            .returning(detection_departure::size)
            .get_results(self.connection)
            .await?;

        self.used_bytes -= sizes.iter().copied().map(i64::from).sum::<i64>();
        Ok(())
    }

    async fn keep_departure(
        &mut self,
        id: UserId,
        kind: DetectionDepartureKind,
        names: &[String],
        avatar: Option<&str>,
        days: i64,
    ) -> QueryResult<()> {
        let size = DEPARTURE_BYTES + json_bytes(&names);
        if self.used_bytes + i64::from(size) > self.context.limit(Limit::DetectionStorageBytes) {
            return Ok(());
        }

        use detection_departure as row;
        diesel::insert_into(row::table)
            .values((
                row::guild_id.eq(&self.context.guild_id),
                row::user_id.eq(id.to_string()),
                row::kind.eq(kind),
                row::names.eq(names),
                row::avatar.eq(avatar),
                row::at.eq(self.context.now),
                row::expires_at.eq(self.context.now + (days * 24).hours()),
                row::size.eq(size),
            ))
            .execute(self.connection)
            .await?;
        self.used_bytes += i64::from(size);

        Ok(())
    }
}

/// Whether anything is kept about who leaves.
fn keeps_departures(settings: &GuildSettings) -> bool {
    let detection = &settings.data.detection;
    let risks = &detection.risk_analysis;
    detection.enabled && (risks.banned_name.enabled || risks.quick_return.enabled)
}

impl App {
    /// Keeps the names of someone who was banned, to compare new members with.
    pub async fn note_ban(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        user: &User,
    ) -> Result<(), Failure> {
        use DetectionDepartureKind::{Banned, Unbanned};
        if !keeps_departures(settings) {
            return Ok(());
        }

        // A member who's still remembered is also known by their nickname here.
        let member = self.cache.member(settings.id, user.id);
        let nick = member.as_ref().and_then(|member| member.nick.as_deref());
        let mut names: Vec<String> = Vec::new();
        let all = [Some(&*user.username), user.global_name.as_deref(), nick];
        for name in all.into_iter().flatten() {
            if !name.is_empty() && !names.iter().any(|known| known == name) {
                names.push(name.to_owned());
            }
        }

        let avatar = user.avatar.as_deref();
        change_cases!(self, settings, |work| {
            // Someone banned again hasn't been let back.
            work.forget_departures(user.id, &[Unbanned, Banned]).await?;
            let check = &work.context.detection().risk_analysis.banned_name;
            let (is_on, days) = (check.enabled, check.banned_within_days);
            if is_on {
                work.keep_departure(user.id, Banned, &names, avatar, days)
                    .await?;
            }
            Ok(())
        })?;
        self.detecting.joining.banned.forget(&settings.id);

        let check = &settings.data.detection.risk_analysis.banned_name;
        if let Some(avatar) = avatar.filter(|_| check.enabled && check.compare_avatars) {
            let queue = Arc::clone(&self.detecting.joining.ban_prints);
            let app = Arc::clone(self);
            let own = Arc::clone(settings);
            let id = user.id;
            let avatar = avatar.to_owned();
            let operation = "Fingerprint a banned account's avatar.";
            self.in_background(settings.id, operation, async move {
                let Ok(_room) = queue.room.try_acquire() else {
                    app.report_unread_avatar(own.id);
                    return Ok(());
                };
                let _turn = queue.running.acquire().await;
                app.print_ban(&own, id, &avatar).await
            });
        }

        Ok(())
    }

    async fn print_ban(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
        avatar: &str,
    ) -> Result<(), Failure> {
        let Some(print) = self.print_avatar(settings, id, avatar).await else {
            return Ok(());
        };

        use detection_departure as row;
        change_cases!(self, settings, |work| {
            let quota = work.context.limit(Limit::DetectionStorageBytes);
            if work.used_bytes + i64::from(PRINT_BYTES) > quota {
                return Ok(());
            }
            let count = diesel::update(row::table)
                .filter(row::guild_id.eq(&work.context.guild_id))
                .filter(row::user_id.eq(id.to_string()))
                .filter(row::kind.eq(DetectionDepartureKind::Banned))
                .filter(row::avatar.eq(avatar))
                .filter(row::avatar_print.is_null())
                .set((
                    row::avatar_print.eq(format!("{print:016x}")),
                    row::size.eq(row::size + PRINT_BYTES),
                ))
                .execute(work.connection)
                .await?;
            work.used_bytes += count as i64 * i64::from(PRINT_BYTES);
            Ok(())
        })?;
        self.detecting.joining.banned.forget(&settings.id);

        Ok(())
    }

    /// Notes that someone's ban was lifted.
    pub async fn note_unban(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
    ) -> Result<(), Failure> {
        use DetectionDepartureKind::{Banned, Unbanned};
        self.note_exit(settings, id, Unbanned, &[Banned, Unbanned])
            .await
    }

    /// Notes that someone was kicked.
    pub async fn note_kick(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
    ) -> Result<(), Failure> {
        use DetectionDepartureKind::Kicked;
        if !settings.data.detection.risk_analysis.quick_return.enabled {
            return Ok(());
        }
        self.note_exit(settings, id, Kicked, &[Kicked]).await
    }

    async fn note_exit(
        &self,
        settings: &Arc<GuildSettings>,
        id: UserId,
        kind: DetectionDepartureKind,
        replaces: &[DetectionDepartureKind],
    ) -> Result<(), Failure> {
        if !keeps_departures(settings) {
            return Ok(());
        }

        change_cases!(self, settings, |work| {
            work.forget_departures(id, replaces).await?;
            let check = &work.context.detection().risk_analysis.quick_return;
            let (is_on, days) = (check.enabled, check.within_days);
            if is_on {
                work.keep_departure(id, kind, &[], None, days).await?;
            }
            Ok(())
        })?;
        self.detecting.joining.banned.forget(&settings.id);

        Ok(())
    }

    /// Finds out how and when someone last had to leave.
    async fn last_exit(
        &self,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Option<(Exit, i64)>, Failure> {
        use DetectionDepartureKind::{Kicked, Unbanned};
        use detection_departure as row;
        let mut connection = self.database.get().await?;
        let found: Option<(DetectionDepartureKind, Timestamp)> = row::table
            .filter(row::guild_id.eq(guild_id.to_string()))
            .filter(row::user_id.eq(id.to_string()))
            .filter(row::kind.eq_any([Kicked, Unbanned]))
            .filter(row::expires_at.gt(Timestamp::now()))
            .order(row::at.desc())
            .select((row::kind, row::at))
            .first(&mut connection)
            .await
            .optional()?;

        Ok(found.map(|(kind, at)| {
            let exit = match kind {
                Kicked => Exit::Kick,
                _ => Exit::Unban,
            };
            (exit, at.as_millisecond())
        }))
    }

    /// Gets a server's banned accounts to compare members with, newest first.
    async fn banned_accounts(&self, guild_id: GuildId) -> Result<Arc<Vec<BannedAccount>>, Failure> {
        type Row = (String, Option<Vec<String>>, Option<String>, Option<String>);

        let load = async {
            use detection_departure as row;
            let mut connection = self.database.get().await?;
            let rows: Vec<Row> = row::table
                .filter(row::guild_id.eq(guild_id.to_string()))
                .filter(row::kind.eq(DetectionDepartureKind::Banned))
                .filter(row::expires_at.gt(Timestamp::now()))
                .order(row::at.desc())
                .limit(MAX_COMPARED_BANS)
                .select((row::user_id, row::names, row::avatar, row::avatar_print))
                .load(&mut connection)
                .await?;

            let accounts = rows.into_iter().filter_map(|(id, names, avatar, print)| {
                let names = names.unwrap_or_default();
                Some(BannedAccount {
                    id: id.parse().ok()?,
                    names: names.iter().map(|name| prepare_name(name)).collect(),
                    avatar,
                    print: print.as_deref().and_then(read_print),
                })
            });

            Ok(Arc::new(accounts.collect()))
        };

        self.detecting.joining.banned.get(guild_id, load).await
    }

    /// Finds the servers that keep who left.
    pub async fn servers_with_departures(&self) -> Result<Vec<String>, Failure> {
        let mut connection = self.database.get().await?;
        let servers = detection_departure::table
            .select(detection_departure::guild_id)
            .distinct()
            .load(&mut connection)
            .await?;
        Ok(servers)
    }

    /// Deletes who left too long ago, or for checks that are off.
    pub async fn expire_departures(&self, settings: &Arc<GuildSettings>) -> Result<(), Failure> {
        use DetectionDepartureKind::{Banned, Kicked, Unbanned};
        use detection_departure as row;
        let risks = &settings.data.detection.risk_analysis;
        let mut off = Vec::new();
        if !risks.banned_name.enabled {
            off.push(Banned);
        }

        if !risks.quick_return.enabled {
            off.extend([Kicked, Unbanned]);
        }

        change_cases!(self, settings, |work| {
            let is_over = row::expires_at.le(work.context.now);
            let sizes: Vec<i32> = diesel::delete(row::table)
                .filter(row::guild_id.eq(&work.context.guild_id))
                .filter(is_over.or(row::kind.eq_any(&off)))
                .returning(row::size)
                .get_results(work.connection)
                .await?;
            work.used_bytes -= sizes.iter().copied().map(i64::from).sum::<i64>();
            Ok(())
        })
    }
}

// Accounts that belong to the same person, as messages of other bots or moderators say.

/// What a link counts as in the storage.
const LINK_BYTES: i32 = 384;

/// The most links of one account that are read.
const MAX_LINKS: i64 = 25;

/// The most accounts one message can link.
const MAX_NAMED: usize = 10;

/// The most of a message that patterns read.
const MAX_READ: usize = 8_000;

#[expect(clippy::expect_used, reason = "the pattern is written here")]
static ACCOUNTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"<@!?\d{17,20}>|(?-u:\b)[0-9]{17,20}(?-u:\b)").expect("the pattern is fine")
});

#[derive(Clone, Debug, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_account_link)]
pub struct AccountLink {
    pub id: i32,
    pub first_id: String,
    pub second_id: String,
    pub pattern_name: String,
    pub channel_id: String,
    pub message_id: String,
    pub created_at: Timestamp,
}

impl AccountLink {
    pub fn other(&self, id: UserId) -> Option<UserId> {
        let other = if self.first_id == id.to_string() {
            &self.second_id
        } else {
            &self.first_id
        };
        other.parse().ok()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LinkOutcome {
    Linked,
    Known,
    /// The plan's limit is reached, or the storage is full.
    NoRoom,
}

/// Which links are removed.
#[derive(Clone, Copy)]
pub enum RemovedLinks<'r> {
    One(i32),
    Pattern(&'r str),
}

fn is_account_id(id: &str) -> bool {
    (17..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// Reads text that's nothing but an account's ID or mention.
fn read_account(text: &str) -> Option<UserId> {
    let text = trim(text);
    let mention = text
        .strip_prefix("<@")
        .and_then(|text| text.strip_suffix('>'));
    let id = mention.map_or(text, |id| id.strip_prefix('!').unwrap_or(id));
    is_account_id(id).then(|| id.parse().ok()).flatten()
}

/// Finds the accounts that a message names, with the main one first.
/// Finds the accounts that a pattern names in a text, or none when it doesn't match.
pub fn test_alt_pattern(pattern: &str, text: &str, sender_id: u64) -> Option<Vec<UserId>> {
    let pattern = Pattern::new(pattern, MatchOptions::default()).ok()?;
    Some(named_accounts(&pattern.captures(text)?, sender_id))
}

fn named_accounts(found: &PatternCaptures, sender_id: u64) -> Vec<UserId> {
    let group = |name: &str, index: usize| {
        let named = found
            .groups
            .iter()
            .find(|group| group.name.as_deref() == Some(name));
        [named, found.groups.get(index)]
            .into_iter()
            .flatten()
            .find_map(|group| read_account(group.value.as_deref()?))
    };
    if let (Some(main), Some(alt)) = (group("main", 0), group("alt", 1))
        && main != alt
    {
        return vec![main, alt];
    }

    let mut ids = Vec::new();
    for account in ACCOUNTS.find_iter(&found.value) {
        let id = read_account(&found.value[account.range()]);
        if let Some(id) = id.filter(|id| id.get() != sender_id && !ids.contains(id)) {
            ids.push(id);
        }
    }

    ids.truncate(MAX_NAMED);

    ids
}

fn reads(pattern: &AltPattern, sender_id: u64, channel_ids: &[ChannelId]) -> bool {
    let senders = &pattern.senders;
    let is_here = |id: &String| {
        let mut ids = channel_ids.iter().take(2);
        ids.any(|known| id.parse() == Ok(*known))
    };
    pattern.enabled
        && senders.iter().any(|id| id.parse() == Ok(sender_id))
        && pattern.channel_id.as_ref().is_none_or(is_here)
}

impl App {
    /// Reads a message for accounts that belong together.
    pub fn read_alt_patterns(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        message: &Arc<IncomingMessage>,
        scope: &Scope,
    ) {
        let detection = &settings.data.detection;
        if !detection.enabled || detection.alt_patterns.is_empty() {
            return;
        }

        let webhook_id = message.webhook_id.map(|id| id.get());
        let sender_id = webhook_id.unwrap_or(message.author.id.get());
        let mut patterns = detection
            .alt_patterns
            .iter()
            .filter(|pattern| reads(pattern, sender_id, &scope.channel_ids))
            .peekable();
        if patterns.peek().is_none() {
            return;
        }

        let member = message.member.as_ref();
        let may_link = webhook_id.is_some()
            || message.author.bot
            || member.is_some_and(|member| self.can_review_cases(settings, member));
        if !may_link {
            return;
        }

        let text = cut(&message.text_with_embeds(), MAX_READ);

        // Messages of these senders are few, so patterns aren't kept between them.
        let found = patterns.find_map(|pattern| {
            let compiled = Pattern::new(&pattern.pattern, MatchOptions::default()).ok()?;
            let found = compiled.captures(&text)?;
            Some((pattern.clone(), named_accounts(&found, sender_id)))
        });
        let Some((pattern, ids)) = found.filter(|(_, ids)| ids.len() > 1) else {
            return;
        };

        let app = Arc::clone(self);
        let own = Arc::clone(settings);
        let place = (message.channel_id, message.id);
        let operation = "Run alt patterns over a message.";
        self.in_background(settings.id, operation, async move {
            app.link_accounts(&own, &pattern, place, &ids).await
        });
    }

    async fn link_accounts(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        pattern: &AltPattern,
        place: (ChannelId, MessageId),
        ids: &[UserId],
    ) -> Result<(), Failure> {
        // Both accounts must be ones Discord knows.
        let mut known = Vec::new();
        for id in ids {
            if self.discord.user(*id).await?.is_some() {
                known.push(*id);
            }
        }

        let [main, others @ ..] = &*known else {
            return Ok(());
        };
        if *main != ids[0] {
            return Ok(());
        }

        for other in others {
            match self
                .add_link(settings, pattern, place, (*main, *other))
                .await?
            {
                LinkOutcome::Known => {}
                LinkOutcome::NoRoom => {
                    let problem = Problem::DetectionAccountLinks;
                    let operation = "Keep two accounts as linked.";
                    self.errors
                        .record(Report::new(settings.id, problem, operation));
                    return Ok(());
                }
                LinkOutcome::Linked => {
                    if !self.hears_risk(settings, RiskCheck::LinkedBanned) {
                        continue;
                    }

                    for (one, other) in [(*main, *other), (*other, *main)] {
                        if self.is_banned(settings.id, other).await?
                            && self.is_member(settings.id, one).await?
                        {
                            self.tell_of_link(settings, one, other).await?;
                        }
                    }
                }
            }
        }

        Ok(())
    }

    async fn add_link(
        &self,
        settings: &Arc<GuildSettings>,
        pattern: &AltPattern,
        (channel_id, message_id): (ChannelId, MessageId),
        (one, other): (UserId, UserId),
    ) -> Result<LinkOutcome, Failure> {
        use detection_account_link as row;
        // They're in the order of their text, as the TypeScript version sorted them.
        let mut pair = [one.to_string(), other.to_string()];
        pair.sort();
        let [first, second] = &pair;

        change_cases!(self, settings, |work| {
            let guild_id = &work.context.guild_id;
            let links = row::table.filter(row::guild_id.eq(guild_id));
            let known: i64 = links
                .filter(row::first_id.eq(first))
                .filter(row::second_id.eq(second))
                .select(count_star())
                .first(work.connection)
                .await?;
            if known > 0 {
                return Ok(LinkOutcome::Known);
            }
            let count: i64 = links.select(count_star()).first(work.connection).await?;
            let quota = work.context.limit(Limit::DetectionStorageBytes);
            if count >= work.context.limit(Limit::AccountLinks)
                || work.used_bytes + i64::from(LINK_BYTES) > quota
            {
                return Ok(LinkOutcome::NoRoom);
            }
            let table = CountedTable::DetectionAccountLink;
            let id = next_id(work.connection, guild_id, table).await?;
            diesel::insert_into(row::table)
                .values((
                    row::guild_id.eq(guild_id),
                    row::id.eq(id),
                    row::first_id.eq(first),
                    row::second_id.eq(second),
                    row::pattern_id.eq(&pattern.id),
                    row::pattern_name.eq(&pattern.name),
                    row::channel_id.eq(channel_id.to_string()),
                    row::message_id.eq(message_id.to_string()),
                    row::created_at.eq(work.context.now),
                    row::size.eq(LINK_BYTES),
                ))
                .execute(work.connection)
                .await?;
            work.used_bytes += i64::from(LINK_BYTES);
            Ok(LinkOutcome::Linked)
        })
    }

    /// Gets what an account is linked to, newest first.
    pub async fn account_links(
        &self,
        guild_id: GuildId,
        id: UserId,
    ) -> Result<Vec<AccountLink>, Failure> {
        use detection_account_link as row;
        let id = id.to_string();

        let mut connection = self.database.get().await?;
        let links = row::table
            .filter(row::guild_id.eq(guild_id.to_string()))
            .filter(row::first_id.eq(&id).or(row::second_id.eq(&id)))
            .order((row::created_at.desc(), row::id.desc()))
            .limit(MAX_LINKS)
            .select(AccountLink::as_select())
            .load(&mut connection)
            .await?;

        Ok(links)
    }

    pub async fn account_link(
        &self,
        guild_id: GuildId,
        id: i32,
    ) -> Result<Option<AccountLink>, Failure> {
        let mut connection = self.database.get().await?;
        let link = detection_account_link::table
            .find((guild_id.to_string(), id))
            .select(AccountLink::as_select())
            .first(&mut connection)
            .await;
        Ok(link.optional()?)
    }

    /// Removes links between accounts. Returns how many there were.
    pub async fn remove_account_links(
        &self,
        settings: &Arc<GuildSettings>,
        which: RemovedLinks<'_>,
    ) -> Result<usize, Failure> {
        use detection_account_link as row;
        change_cases!(self, settings, |work| {
            let links = diesel::delete(row::table)
                .filter(row::guild_id.eq(&work.context.guild_id))
                .into_boxed();
            let links = match which {
                RemovedLinks::One(id) => links.filter(row::id.eq(id)),
                RemovedLinks::Pattern(id) => links.filter(row::pattern_id.eq(id)),
            };
            let sizes: Vec<i32> = links
                .returning(row::size)
                .get_results(work.connection)
                .await?;
            work.used_bytes -= sizes.iter().copied().map(i64::from).sum::<i64>();
            Ok(sizes.len())
        })
    }

    /// Tells of a new member who's linked to someone banned.
    pub async fn check_joiner_links(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        id: UserId,
    ) -> Result<(), Failure> {
        if !self.hears_risk(settings, RiskCheck::LinkedBanned) {
            return Ok(());
        }

        for link in self.account_links(settings.id, id).await? {
            if let Some(other) = link.other(id)
                && self.is_banned(settings.id, other).await?
            {
                return self.tell_of_link(settings, id, other).await;
            }
        }

        Ok(())
    }

    /// Tells of the members who are linked to someone just banned.
    pub async fn check_banned_links(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        id: UserId,
    ) -> Result<(), Failure> {
        if !self.hears_risk(settings, RiskCheck::LinkedBanned) {
            return Ok(());
        }

        for link in self.account_links(settings.id, id).await? {
            if let Some(other) = link.other(id)
                && self.is_member(settings.id, other).await?
            {
                self.tell_of_link(settings, other, id).await?;
            }
        }

        Ok(())
    }

    async fn tell_of_link(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        member_id: UserId,
        banned_id: UserId,
    ) -> Result<(), Failure> {
        let risks = &settings.data.detection.risk_analysis;
        let now = Timestamp::now().as_millisecond();
        let check = RiskCheck::LinkedBanned;
        let signal = NewSignal {
            related: vec![(SubjectKind::Member, banned_id.to_string())],
            ..member_signal(check, member_id, risks, now, json!({}))
        };
        self.send_risks(settings, vec![signal]).await
    }

    /// Notes that someone was just banned, or let back.
    pub fn remember_ban(&self, guild_id: GuildId, id: UserId, is_banned: bool) {
        let bans = &self.detecting.joining.bans;
        bans.set((guild_id, id), is_banned);
    }

    pub async fn is_banned(&self, guild_id: GuildId, id: UserId) -> Result<bool, Failure> {
        let bans = &self.detecting.joining.bans;
        let ask = async { Ok(self.discord.ban(guild_id, id).await?.is_some()) };
        bans.get((guild_id, id), ask).await
    }

    async fn is_member(&self, guild_id: GuildId, id: UserId) -> Result<bool, Failure> {
        Ok(self.discord.member(guild_id, id).await?.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn likeness(first: &str, second: &str) -> f64 {
        name_likeness(&prepare_name(first), &prepare_name(second))
    }

    #[test]
    fn compares_names_by_their_letters() {
        assert_eq!(likeness("Ｒépaint.Fan", "repaintfan"), 1.0);
        assert_eq!(likeness("a", "a"), 0.0);
        // Seven of eight and nine pairs are shared.
        assert!((likeness("repaintfa", "repaintfxn") - 14.0 / 17.0).abs() < 1e-9);
        assert_eq!(print_likeness(0b1011, 0b1000), 1.0 - 2.0 / 64.0);
    }

    #[test]
    fn finds_the_accounts_a_message_names() {
        let find = |pattern: &str, text: &str| {
            let pattern = Pattern::new(pattern, MatchOptions::default()).unwrap();
            let found = named_accounts(&pattern.captures(text).unwrap(), 99_999_999_999_999_999);
            found.iter().map(|id| id.get() % 100).collect::<Vec<_>>()
        };
        let text = "<@11111111111111101> is an alt of 11111111111111102";
        assert_eq!(find(r"(?<alt>\S+) is an alt of (?<main>\S+)", text), [2, 1]);
        assert_eq!(find(r"(\S+) is an alt of (\S+)", text), [1, 2]);
        let text = "Linked: 11111111111111103, <@!11111111111111104>, 11111111111111103, 99999999999999999";
        assert_eq!(find("Linked: .*", text), [3, 4]);
    }
}
