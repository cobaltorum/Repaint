//! What happens in servers right now: the numbers counted as it does, the Live page, the overview,
//! and the test of unsaved flows.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    sync::Mutex,
    time::Duration,
};

use diesel::{
    QueryableByName, sql_query,
    sql_types::{BigInt, Nullable, Text, Timestamptz},
};
use diesel_async::RunQueryDsl;
use futures_util::{StreamExt, stream};
use jiff::{SignedDuration, Timestamp};
use repaint_config::tiers::Limit;
use repaint_database::tables::{SignalSource, SignalSourceType};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time::timeout;

use super::{
    Answered, Context, FULL_NAME_TIME, NAME_TIME, Refusal,
    cases::{Entry, Search, Sort, View, known, last_page},
    ensure, read,
    views::{AuditRow, FoundSignal},
};
use crate::{
    app::App,
    lib::{
        detection::{redis_failed, test_flows},
        handling::{Failure, Place},
        settings::GuildSettings,
        utils::{ChannelId, GuildId, Recent, lock},
    },
};

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;

/// How long seconds are kept in Redis for a server after someone looked at its Live page.
const WATCHED_FOR: i64 = 15 * SECOND;

const MAX_COUNTED_CHANNELS: usize = 500;

/// How long a server or channel where nothing happens is remembered.
const IDLE: i64 = 15 * MINUTE;

/// How many scans are timed, and for how long each counts.
const MAX_SCAN_TIMES: usize = 256;
const SCAN_TIMES_KEPT: i64 = 5 * MINUTE;

/// How many minutes wait while Redis can't be reached.
const MAX_UNWRITTEN_MINUTES: usize = 60;

const REDIS_TIMEOUT: Duration = Duration::from_secs(2);
const WRITES_AT_ONCE: usize = 100;
const REPORT_EVERY: Duration = Duration::from_secs(10 * 60);

// Counting.

/// What's counted about a server.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Counts {
    pub messages: i64,
    pub scanned: i64,
    pub signals: i64,
    pub not_checked: i64,
}

impl Counts {
    fn add(&mut self, more: Self) {
        self.messages += more.messages;
        self.scanned += more.scanned;
        self.signals += more.signals;
        self.not_checked += more.not_checked;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Point {
    at: i64,
    #[serde(default)]
    counts: Counts,
}

/// Counts of the last few moments.
struct Window {
    /// How long a moment is.
    moment: i64,
    kept: i64,
    counts: VecDeque<(i64, Counts)>,
}

impl Window {
    fn new(moment: i64, kept: i64) -> Self {
        Self {
            moment,
            kept,
            counts: VecDeque::new(),
        }
    }

    fn add(&mut self, now: i64, more: Counts) {
        let moment = now / self.moment;
        let oldest = moment - self.kept / self.moment;
        while self.counts.front().is_some_and(|(at, _)| *at <= oldest) {
            self.counts.pop_front();
        }

        match self.counts.back_mut() {
            Some((at, counts)) if *at == moment => counts.add(more),
            _ => self.counts.push_back((moment, more)),
        }
    }

    fn sum(&self, now: i64, since: i64) -> Counts {
        let oldest = now / self.moment - since / self.moment;
        let mut sum = Counts::default();
        let counted = self.counts.iter().filter(|(at, _)| *at > oldest);
        counted.for_each(|(_, counts)| sum.add(*counts));
        sum
    }
}

struct Server {
    recent: Window,
    /// Each channel's counts, and when it was last used.
    channels: HashMap<ChannelId, (Window, i64)>,
    /// What came since seconds were last written.
    second: Counts,
    /// Minutes that weren't written yet.
    minutes: BTreeMap<i64, Counts>,
    /// When scans ended, and how long each took.
    scan_times: VecDeque<(i64, i64)>,
    watched_until: i64,
    used_at: i64,
}

impl Server {
    fn new(now: i64) -> Self {
        Self {
            recent: Window::new(SECOND, MINUTE),
            channels: HashMap::new(),
            second: Counts::default(),
            minutes: BTreeMap::new(),
            scan_times: VecDeque::new(),
            watched_until: 0,
            used_at: now,
        }
    }

    fn count(&mut self, now: i64, counts: Counts, channel_id: Option<ChannelId>) {
        self.used_at = now;
        self.second.add(counts);
        self.recent.add(now, counts);
        let minute = now / MINUTE * MINUTE;
        self.minutes.entry(minute).or_default().add(counts);
        let Some(id) = channel_id else { return };
        if self.channels.len() >= MAX_COUNTED_CHANNELS && !self.channels.contains_key(&id) {
            return;
        }

        let new = || (Window::new(5 * SECOND, 5 * MINUTE), now);
        let (window, used_at) = self.channels.entry(id).or_insert_with(new);
        window.add(now, counts);
        *used_at = now;
    }

    /// Gets how long most scans took at most.
    fn scan_time(&self, now: i64, percent: usize) -> Option<i64> {
        let mut times: Vec<_> = self
            .scan_times
            .iter()
            .filter(|(at, _)| now - at <= SCAN_TIMES_KEPT)
            .map(|(_, took)| *took)
            .collect();

        times.sort_unstable();
        let index = (percent * times.len()).div_ceil(100).saturating_sub(1);

        times.get(index).copied()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Series {
    Seconds,
    Minutes,
}

impl Series {
    fn key(self, guild_id: GuildId) -> String {
        let name = match self {
            Self::Seconds => "seconds",
            Self::Minutes => "minutes",
        };
        format!("repaint:live:{guild_id}:{name}")
    }

    /// How long it's kept, in milliseconds.
    fn kept(self, settings: &GuildSettings) -> i64 {
        match self {
            Self::Seconds => settings.limit(Limit::LiveSecondMinutes) * MINUTE,
            Self::Minutes => settings.limit(Limit::LiveMinuteHours) * 60 * MINUTE,
        }
    }
}

type Write = (GuildId, Series, Point);

#[derive(Default)]
struct Servers(HashMap<GuildId, Server>);

impl Servers {
    fn server(&mut self, id: GuildId, now: i64) -> &mut Server {
        self.0.entry(id).or_insert_with(|| Server::new(now))
    }

    /// Takes what has to be written, and forgets servers where nothing happens.
    ///
    /// # Arguments
    ///
    /// * `is_last` - Whether the minute that isn't over is written too, as the program stops.
    fn take(&mut self, now: i64, is_last: bool) -> Vec<Write> {
        let minute = now / MINUTE * MINUTE;
        let mut writes = Vec::new();
        for (id, server) in &mut self.0 {
            let counts = std::mem::take(&mut server.second);
            if server.watched_until > now {
                let at = now / SECOND * SECOND;
                writes.push((*id, Series::Seconds, Point { at, counts }));
            }

            let current = server.minutes.split_off(&minute);
            let mut over = std::mem::replace(&mut server.minutes, current);
            if is_last {
                over.append(&mut server.minutes);
            }

            let over = over.into_iter();
            writes.extend(over.map(|(at, counts)| (*id, Series::Minutes, Point { at, counts })));
            server
                .channels
                .retain(|_, (_, used_at)| now - *used_at <= IDLE);
        }

        self.0.retain(|_, server| {
            !server.minutes.is_empty() || server.watched_until > now || now - server.used_at <= IDLE
        });

        writes
    }

    /// Puts a minute back that couldn't be written.
    fn put_back(&mut self, id: GuildId, point: Point, now: i64) {
        let minutes = &mut self.server(id, now).minutes;
        minutes.entry(point.at).or_default().add(point.counts);
        while minutes.len() > MAX_UNWRITTEN_MINUTES {
            minutes.pop_first();
        }
    }
}

pub struct Live {
    counting_since: i64,
    servers: Mutex<Servers>,
    reported: Recent<&'static str>,
}

fn now() -> i64 {
    Timestamp::now().as_millisecond()
}

impl Live {
    pub fn new() -> Self {
        Self {
            counting_since: now(),
            servers: Mutex::default(),
            reported: Recent::new(10),
        }
    }

    pub fn count(&self, guild_id: GuildId, counts: Counts, channel_id: Option<ChannelId>) {
        if counts != Counts::default() {
            let now = now();
            let mut servers = lock(&self.servers);
            servers.server(guild_id, now).count(now, counts, channel_id);
        }
    }

    pub fn scan_took(&self, guild_id: GuildId, took: Duration) {
        let now = now();
        let mut servers = lock(&self.servers);
        let server = servers.server(guild_id, now);
        server.used_at = now;
        if server.scan_times.len() == MAX_SCAN_TIMES {
            server.scan_times.pop_front();
        }
        server.scan_times.push_back((now, took.as_millis() as i64));
    }

    /// Gets how long half of a server's scans took at most lately, and nearly all of them.
    pub fn scan_times(&self, guild_id: GuildId) -> (Option<i64>, Option<i64>) {
        let servers = lock(&self.servers);
        let now = now();
        let time = |percent| servers.0.get(&guild_id)?.scan_time(now, percent);
        (time(50), time(95))
    }

    fn watch(&self, guild_id: GuildId) {
        let now = now();
        lock(&self.servers).server(guild_id, now).watched_until = now + WATCHED_FOR;
    }

    fn last_minute(&self, guild_id: GuildId) -> Counts {
        let servers = lock(&self.servers);
        let server = servers.0.get(&guild_id);
        server.map_or_else(Counts::default, |server| server.recent.sum(now(), MINUTE))
    }

    /// Gets channels' messages of the last minute, and their scans of the last five.
    fn channels(&self, guild_id: GuildId) -> HashMap<String, (i64, i64)> {
        let servers = lock(&self.servers);
        let now = now();
        let channels = servers.0.get(&guild_id).into_iter();
        let channels = channels
            .flat_map(|server| &server.channels)
            .map(|(id, (window, _))| {
                let messages = window.sum(now, MINUTE).messages;
                (
                    id.to_string(),
                    (messages, window.sum(now, 5 * MINUTE).scanned),
                )
            });

        channels.filter(|(_, counts)| *counts != (0, 0)).collect()
    }
}

/// Reads what Redis kept. What was written in parts is added up.
fn read_points(entries: &[String], after: i64) -> Vec<Point> {
    let mut points: BTreeMap<i64, Counts> = BTreeMap::new();
    for entry in entries {
        if let Ok(point) = serde_json::from_str::<Point>(entry)
            && point.at > after
        {
            points.entry(point.at).or_default().add(point.counts);
        }
    }

    let points = points.into_iter();

    points.map(|(at, counts)| Point { at, counts }).collect()
}

async fn in_time<T>(asked: impl Future<Output = redis::RedisResult<T>>) -> Result<T, Failure> {
    match timeout(REDIS_TIMEOUT, asked).await {
        Ok(answer) => answer.map_err(redis_failed),
        Err(_) => Err(Failure::Other("Redis didn't answer in time.".to_owned())),
    }
}

impl App {
    fn report_live(&self, failure: &Failure, operation: &'static str) {
        if self.dashboard.live.reported.claim(operation, REPORT_EVERY) {
            self.report(failure, operation, Place::default());
        }
    }

    /// Writes what was counted to Redis.
    ///
    /// # Arguments
    ///
    /// * `is_last` - Whether the program stops, so the minute that isn't over is written too.
    pub async fn write_live_numbers(&self, is_last: bool) {
        let live = &self.dashboard.live;
        let writes = lock(&live.servers).take(now(), is_last);
        let writing = stream::iter(writes).for_each_concurrent(WRITES_AT_ONCE, async |write| {
            let (guild_id, series, point) = write;
            if let Err(failure) = self.write_live_point(guild_id, series, point).await {
                if series == Series::Minutes {
                    lock(&live.servers).put_back(guild_id, point, now());
                }
                self.report_live(&failure, "Could not write the Live page's numbers.");
            }
        });

        writing.await;
    }

    async fn write_live_point(
        &self,
        guild_id: GuildId,
        series: Series,
        point: Point,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let key = series.key(guild_id);
        let kept = series.kept(&settings);
        let mut writes = redis::pipe();
        writes
            .atomic()
            .zadd(&key, json!(point).to_string(), point.at);
        writes.zrembyscore(&key, "-inf", now() - kept);
        writes.expire(&key, kept / SECOND);

        in_time(writes.exec_async(&mut self.redis.clone())).await
    }

    async fn live_history(
        &self,
        settings: &GuildSettings,
        after: &After,
    ) -> Result<Value, Failure> {
        let read = async |series: Series, after: i64| {
            let from = after.max(now() - series.kept(settings));
            let mut redis = self.redis.clone();
            let mut asked = redis::cmd("ZRANGEBYSCORE");

            // The bracket leaves out the time itself.
            asked
                .arg(series.key(settings.id))
                .arg(format!("({from}"))
                .arg("+inf");
            let entries: Vec<String> = in_time(asked.query_async(&mut redis)).await?;

            Ok::<_, Failure>(read_points(&entries, from))
        };

        let (seconds, minutes) = tokio::try_join!(
            read(Series::Seconds, after.second),
            read(Series::Minutes, after.minute)
        )?;
        Ok(json!({ "seconds": seconds, "minutes": minutes }))
    }
}

// The Live page.

const FEED_PAGE_SIZE: i64 = 50;
const MAX_BOARD_CHANNELS: usize = 25;

/// The last second and minute the page has already.
#[derive(Deserialize)]
struct After {
    second: i64,
    minute: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Query {
    source: Option<String>,
    channel_id: Option<ChannelId>,
    page: i64,
    after: After,
}

/// How busy a channel is.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Busyness {
    #[serde(skip)]
    channel_id: String,
    messages1m: i64,
    scanned5m: i64,
    signals5m: i64,
    signals15m: i64,
    is_hot: bool,
}

#[derive(QueryableByName)]
struct ChannelSignals {
    #[diesel(sql_type = Text)]
    channel_id: String,
    #[diesel(sql_type = BigInt)]
    recent: i64,
    #[diesel(sql_type = BigInt)]
    count: i64,
}

/// Ranks channels: hot ones first, and then those with the most signals and messages.
fn rank_channels(
    counted: &HashMap<String, (i64, i64)>,
    signals: &[ChannelSignals],
    (hot_5m, hot_15m): (i64, i64),
) -> Vec<Busyness> {
    let signals: HashMap<&str, (i64, i64)> = signals
        .iter()
        .map(|channel| (&*channel.channel_id, (channel.recent, channel.count)))
        .collect();
    let ids: BTreeSet<&str> = counted
        .keys()
        .map(|id| &**id)
        .chain(signals.keys().copied())
        .collect();
    let channels = ids.into_iter().map(|id| {
        let (messages1m, scanned5m) = counted.get(id).copied().unwrap_or_default();
        let (signals5m, signals15m) = signals.get(id).copied().unwrap_or_default();
        Busyness {
            channel_id: id.to_owned(),
            messages1m,
            scanned5m,
            signals5m,
            signals15m,
            is_hot: signals5m >= hot_5m || signals15m >= hot_15m,
        }
    });

    let mut channels: Vec<_> = channels.collect();

    // Channels that are as busy stay in the order of their IDs.
    channels.sort_by_key(|channel| {
        let heat = channel.signals5m * 10 + channel.messages1m;
        (!channel.is_hot, -heat, -channel.signals15m)
    });
    channels.truncate(MAX_BOARD_CHANNELS);

    channels
}

impl Context {
    /// Gets a page of the newest signals, with how many match and the page's number.
    async fn live_feed(
        &self,
        query: &Query,
        reach: i64,
    ) -> Result<(Vec<FoundSignal>, i64, i64), Refusal> {
        #[derive(QueryableByName)]
        struct Counted {
            #[diesel(sql_type = BigInt)]
            count: i64,
        }
        let source = known(
            SignalSource::ALL,
            SignalSource::name,
            &query.source,
            "source",
        )?;

        let ask = |selected: &str| {
            sql_query(format!(
                r#"WITH reached AS (
                    SELECT id, source, plugin_app_id, kind, confidence, fallback, member_id,
                        channel_id, created_at
                    FROM "DetectionSignal" WHERE guild_id = $1
                    ORDER BY created_at DESC, id DESC LIMIT $2
                ), matching AS (
                    SELECT * FROM reached
                    WHERE ($3 IS NULL OR source = $3) AND ($4 IS NULL OR channel_id = $4)
                ) {selected}"#
            ))
            .bind::<Text, _>(self.guild.id.to_string())
            .bind::<BigInt, _>(reach)
            .bind::<Nullable<SignalSourceType>, _>(source)
            .bind::<Nullable<Text>, _>(query.channel_id.map(|id| id.to_string()))
        };

        let mut connection = self.app.database.get().await?;
        let counted = ask("SELECT count(*) AS count FROM matching");
        let Counted { count: total } = counted.get_result(&mut connection).await?;
        let page = query.page.min(last_page(total, FEED_PAGE_SIZE));
        let skipped = (page - 1) * FEED_PAGE_SIZE;
        let signals = ask(&format!(
            "SELECT * FROM matching ORDER BY created_at DESC, id DESC
                LIMIT {FEED_PAGE_SIZE} OFFSET {skipped}"
        ));

        Ok((signals.load(&mut connection).await?, total, page))
    }

    async fn channel_signals(&self) -> Result<Vec<ChannelSignals>, Failure> {
        let ago = |minutes| Timestamp::now() - SignedDuration::from_mins(minutes);

        let mut connection = self.app.database.get().await?;
        let signals = sql_query(
            r#"SELECT channel_id, count(*) AS count,
                count(*) FILTER (WHERE created_at > $3) AS recent
            FROM "DetectionSignal"
            WHERE guild_id = $1 AND channel_id IS NOT NULL AND created_at > $2
            GROUP BY channel_id"#,
        )
        .bind::<Text, _>(self.guild.id.to_string())
        .bind::<Timestamptz, _>(ago(15))
        .bind::<Timestamptz, _>(ago(5))
        .load(&mut connection)
        .await?;

        Ok(signals)
    }

    pub(super) async fn live(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            query: Query,
        }
        let Input { query } = read(input)?;
        ensure((1..=1_000).contains(&query.page), "page")?;
        ensure(query.after.second >= 0 && query.after.minute >= 0, "after")?;

        let app = &self.app;
        let settings = &self.settings;
        let guild_id = self.guild.id;
        let detection = &settings.data.detection;
        let live = &app.dashboard.live;
        let reach = settings.limit(Limit::LiveEvents);

        if detection.enabled {
            live.watch(guild_id);
        }

        let history = async {
            let history = app
                .live_history(settings, &query.after)
                .await
                .inspect_err(|failure| {
                    app.report_live(failure, "Could not read the Live page's numbers.");
                });
            Ok::<_, Refusal>(history.ok())
        };

        let (history, (signals, total, page), flagged, pipeline) = tokio::try_join!(
            history,
            self.live_feed(&query, reach),
            async { Ok(self.channel_signals().await?) },
            async { Ok(app.describe_scanning(settings).await?) },
        )?;

        let found = self.find_signals(signals).await?;
        let lookups = self
            .lookups(self.viewer().await?, found.people(), [], NAME_TIME)
            .await;

        let hot = (
            detection.live.hot_signals_5m,
            detection.live.hot_signals_15m,
        );
        let shares: HashMap<String, f64> = app
            .scan_shares(settings)
            .into_iter()
            .map(|share| {
                let sampled = (share.scans / share.messages * 100.0).round();
                (share.channel_id.to_string(), sampled)
            })
            .collect();

        let channels = rank_channels(&live.channels(guild_id), &flagged, hot);
        let channels = channels.iter().map(|channel| {
            let mut described = json!(channel);
            described["channel"] = lookups.channel(&channel.channel_id);
            described["sampledPercent"] = json!(shares.get(&channel.channel_id));
            described
        });

        let peaks = app.active_peaks(guild_id).into_iter().map(|peak| {
            // A channel is named only to those who can see it.
            let name = peak.channel_id.map(|id| lookups.channel(id));
            let name = name.as_ref().and_then(|channel| channel["name"].as_str());
            let name = name.map(|name| format!("#{name}"));
            json!({ "words": peak.describe(name.as_deref()), "startedAt": peak.started_at })
        });

        Ok(json!({
            "isOn": detection.enabled,
            "countingSince": live.counting_since,
            "lastMinute": detection.enabled.then(|| live.last_minute(guild_id)),
            "history": history,
            "kept": {
                "secondMinutes": settings.limit(Limit::LiveSecondMinutes),
                "minuteHours": settings.limit(Limit::LiveMinuteHours),
            },
            "channels": channels.collect::<Value>(),
            "pipeline": pipeline,
            "peaks": peaks.collect::<Value>(),
            "feed": {
                "signals": found.describe(&lookups),
                "page": page,
                "pageSize": FEED_PAGE_SIZE,
                "total": total,
                "reach": reach,
            },
        }))
    }

    // The overview.

    pub(super) async fn overview(&self) -> Answered {
        let app = &self.app;
        let settings = &self.settings;
        let live = &app.dashboard.live;
        let is_on = settings.data.detection.enabled;
        let search = Search::new(View::Queue, Sort::Score, 1);
        let (mut waiting, queue, actions, pipeline, plugins) = tokio::try_join!(
            self.list(search),
            async { Ok(self.queue_fill().await?) },
            async { Ok(self.automatic_actions(10).await?) },
            async { Ok(app.describe_scanning(settings).await?) },
            async { Ok(self.plugin_health().await?) },
        )?;

        waiting.entries.truncate(5);
        let people = waiting.entries.iter().flat_map(Entry::people);
        let people = people.chain(actions.iter().flat_map(AuditRow::people));
        let lookups = self
            .lookups(self.viewer().await?, people, [], NAME_TIME)
            .await;
        let entries = waiting.entries.iter().map(|entry| entry.describe(&lookups));
        let actions = actions.iter().filter_map(|row| row.describe(&lookups));

        Ok(json!({
            "isOn": is_on,
            "countingSince": live.counting_since,
            "lastMinute": is_on.then(|| live.last_minute(self.guild.id)),
            "pipeline": pipeline,
            "queue": queue,
            "waiting": entries.collect::<Value>(),
            "waitingTotal": waiting.total,
            "automatic": actions.collect::<Value>(),
            "plugins": plugins,
        }))
    }

    /// Describes how the apps are doing that send kinds of signals.
    async fn plugin_health(&self) -> Result<Value, Failure> {
        let app = &self.app;
        let settings = &self.settings;
        let detection = &settings.data.detection;
        let apps: Vec<_> = detection
            .running_apps(&settings.plan.limits)
            .filter(|it| !it.kinds.is_empty())
            .collect();
        if !detection.enabled || apps.is_empty() {
            return Ok(json!([]));
        }

        let states = app.plugin_states(settings.id).await?;
        let webhooks = app.plugin_webhooks(settings.id).await?;
        let quiet_after = detection.plugins.quiet_after_minutes * MINUTE;
        let apps = apps.iter().map(|plugin| {
            let state = states.get(&plugin.id);
            let heard_at = state.map(|state| state.heard_at.as_millisecond());
            let webhook = webhooks.get(&plugin.id);

            json!({
                "name": app.app_name(settings, &plugin.id),
                "heardAt": heard_at,
                "isQuiet": heard_at.is_none_or(|at| now() - at > quiet_after),
                "accepted": state.map_or(0, |state| state.accepted),
                "refused": state.map_or(0, |state| state.refused),
                "isWebhookFailing": webhook.is_some_and(|webhook| webhook.failed_at.is_some()),
            })
        });

        Ok(apps.collect())
    }

    // Testing flows.

    pub(super) async fn test_flows(&self, input: &Value) -> Answered {
        /// How many of the highest scoring cases are shown.
        const SHOWN_CASES: usize = 25;

        #[derive(Deserialize)]
        struct Input {
            detection: String,
        }
        let Input { detection } = read(input)?;
        ensure(repaint_text::length(&detection) <= 262_144, "detection")?;

        let tested = match test_flows(&self.app, &self.settings, &detection).await? {
            Ok(tested) => tested,
            Err(problem) => return Ok(json!({ "status": "invalid", "problem": problem })),
        };
        let mut shown: Vec<_> = tested.cases.iter().collect();
        shown.sort_by_key(|case| -case.state.peak_score);
        shown.truncate(SHOWN_CASES);
        let people = shown
            .iter()
            .filter_map(|case| case.subject.member_id.clone());
        let lookups = self
            .lookups(self.viewer().await?, people, [], FULL_NAME_TIME)
            .await;
        let cases = shown.iter().map(|case| {
            let subject = &case.subject;
            json!({
                "flowName": case.flow_name,
                "subject": {
                    "type": subject.kind,
                    "id": subject.id,
                    "member": lookups.someone(subject.member_id.as_deref()),
                    "channel": null,
                },
                "peakScore": case.state.peak_score,
                "levelScore": case.state.level_score,
                "status": case.status,
                "isEscalated": case.state.is_escalated,
                "isUnread": case.is_unread,
                "actions": case.describe_actions(),
            })
        });

        let with = |status| {
            tested
                .cases
                .iter()
                .filter(|case| case.status == status)
                .count()
        };

        Ok(json!({
            "status": "ran",
            "signals": tested.signals,
            "days": self.settings.limit(Limit::SignalRetentionDays),
            "cases": cases.collect::<Value>(),
            "totals": {
                "cases": tested.cases.len(),
                "acted": with("acted"),
                "waiting": with("waiting"),
                "ignored": tested.ignored,
                "routed": tested.routed,
                "refused": tested.refused,
            },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: GuildId = GuildId::new(1);

    fn messages(messages: i64) -> Counts {
        Counts {
            messages,
            ..Counts::default()
        }
    }

    #[test]
    fn counts_the_last_moments() {
        let mut window = Window::new(SECOND, MINUTE);
        window.add(0, messages(1));
        window.add(30_000, messages(2));
        window.add(30_500, messages(3));
        assert_eq!(window.sum(59_999, MINUTE), messages(6));
        assert_eq!(window.sum(60_000, MINUTE), messages(5));
        window.add(100_000, messages(1));
        assert_eq!(window.counts.len(), 1);
    }

    #[test]
    fn writes_minutes_once_they_are_over() {
        let mut servers = Servers::default();
        servers.server(SERVER, 0).count(10, messages(1), None);
        assert!(servers.take(MINUTE - 1, false).is_empty());
        servers.server(SERVER, 0).count(MINUTE, messages(2), None);

        let first = Point {
            at: 0,
            counts: messages(1),
        };
        assert_eq!(
            servers.take(MINUTE, false),
            [(SERVER, Series::Minutes, first)]
        );
        servers.put_back(SERVER, first, MINUTE);
        assert_eq!(servers.take(MINUTE + 1, true).len(), 2);
        servers.take(MINUTE + IDLE + 1, false);
        assert!(servers.0.is_empty());
    }

    #[test]
    fn adds_up_points_written_in_parts() {
        let entries = [
            r#"{"at":5,"counts":{"messages":1}}"#,
            r#"{"at":5,"counts":{"messages":2,"notChecked":0}}"#,
            r#"{"at":1,"counts":{"messages":9}}"#,
            "broken",
        ];

        let points = read_points(&entries.map(str::to_owned), 1);
        let counts = messages(3);
        assert_eq!(points, [Point { at: 5, counts }]);
    }

    #[test]
    fn ranks_hot_channels_first() {
        let busy = [("1", 200), ("2", 1)];
        let counted = busy.map(|(id, messages)| (id.to_owned(), (messages, 0)));
        let signals = [ChannelSignals {
            channel_id: "3".to_owned(),
            recent: 2,
            count: 2,
        }];
        let ranked = rank_channels(&counted.into(), &signals, (2, 5));
        let ids: Vec<_> = ranked.iter().map(|channel| &*channel.channel_id).collect();
        assert_eq!(ids, ["3", "1", "2"]);
    }
}
