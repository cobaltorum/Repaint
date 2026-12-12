//! Log lines meant to be read when something's wrong: a UTC timestamp, a level, and a sentence
//! that says what happened and what the service is doing about it.
//!
//! Repeating failures, such as Redis being down, are logged when they start, about once a minute
//! while they last, and when they end, instead of on every retry.

use std::{
    fmt,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Copy)]
pub enum Level {
    Info,
    Warn,
    Error,
}

/// Writes one line to standard error, which Docker and Dokploy collect.
pub fn write(level: Level, message: fmt::Arguments<'_>) {
    let level = match level {
        Level::Info => "INFO ",
        Level::Warn => "WARN ",
        Level::Error => "ERROR",
    };

    eprintln!("{} {level} {message}", timestamp(SystemTime::now()));
}

macro_rules! info {
    ($($argument:tt)*) => { $crate::log::write($crate::log::Level::Info, format_args!($($argument)*)) };
}

macro_rules! warning {
    ($($argument:tt)*) => { $crate::log::write($crate::log::Level::Warn, format_args!($($argument)*)) };
}

macro_rules! error {
    ($($argument:tt)*) => { $crate::log::write($crate::log::Level::Error, format_args!($($argument)*)) };
}

pub(crate) use {error, info, warning};

/// Formats a time as UTC with milliseconds, such as `2026-11-29T21:31:00.123Z`.
fn timestamp(time: SystemTime) -> String {
    let since_epoch = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let seconds = since_epoch.as_secs();
    let (year, month, day) = civil_from_days((seconds / 86_400) as i64);
    let second_of_day = seconds % 86_400;

    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        second_of_day / 3_600,
        second_of_day / 60 % 60,
        second_of_day % 60,
        since_epoch.subsec_millis()
    )
}

/// Converts days since the Unix epoch to a calendar date, using Howard Hinnant's algorithm.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_index + 2) / 5 + 1) as u32;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);

    (year, month, day)
}

/// Formats a duration for people: `450 ms`, `12.3 s`, `4m 05s`, or `2h 10m`.
pub fn duration(duration: Duration) -> String {
    let milliseconds = duration.as_millis();

    if milliseconds < 1_000 {
        return format!("{milliseconds} ms");
    }

    let seconds = duration.as_secs();

    if seconds < 60 {
        format!("{:.1} s", duration.as_secs_f64())
    } else if seconds < 3_600 {
        format!("{}m {:02}s", seconds / 60, seconds % 60)
    } else {
        format!("{}h {:02}m", seconds / 3_600, seconds / 60 % 60)
    }
}

/// Formats a size in bytes, such as `512 B`, `3.4 MB`, or `1.2 GB`.
pub fn bytes(value: i64) -> String {
    let value = value.max(0) as f64;

    match value {
        value if value < 1_000.0 => format!("{value} B"),
        value if value < 1_000_000.0 => format!("{:.1} KB", value / 1_000.0),
        value if value < 1_000_000_000.0 => format!("{:.1} MB", value / 1_000_000.0),
        value => format!("{:.2} GB", value / 1_000_000_000.0),
    }
}

/// Formats a count with the right form of its noun, such as `1 shard` or `1,200 shards`.
pub fn plural(value: u64, singular: &str, plural: &str) -> String {
    format!(
        "{} {}",
        count(value),
        if value == 1 { singular } else { plural }
    )
}

/// Formats a count with thousands separators, such as `12,345`.
pub fn count(value: u64) -> String {
    let digits = value.to_string();
    let mut formatted = String::with_capacity(digits.len() + digits.len() / 3);

    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            formatted.push(',');
        }
        formatted.push(digit);
    }

    formatted
}

/// How often an ongoing failure is logged again.
const OUTAGE_REMINDER: Duration = Duration::from_secs(60);

/// Tracks one kind of repeating failure, so it's logged when it starts, about once a minute
/// while it lasts, and when it ends.
pub struct Outage {
    started: Option<Instant>,
    attempts: u64,
    last_logged: Option<Instant>,

    /// What happens next, mentioned when the failure starts, such as "retrying every second".
    retry: &'static str,
}

impl Default for Outage {
    fn default() -> Self {
        Self::new("retrying every second")
    }
}

impl Outage {
    /// Starts tracking a failure whose first line says what happens next.
    pub fn new(retry: &'static str) -> Self {
        Self {
            started: None,
            attempts: 0,
            last_logged: None,
            retry,
        }
    }

    /// Records a failure.
    ///
    /// # Returns
    ///
    /// A description of how long it has lasted, when this failure should be logged.
    pub fn fail(&mut self) -> Option<String> {
        let now = Instant::now();
        let started = *self.started.get_or_insert(now);

        self.attempts += 1;

        let is_due = self
            .last_logged
            .is_none_or(|logged| now.duration_since(logged) >= OUTAGE_REMINDER);
        if !is_due {
            return None;
        }

        self.last_logged = Some(now);

        Some(if self.attempts == 1 {
            self.retry.to_owned()
        } else {
            format!(
                "still failing after {} and {}",
                duration(now.duration_since(started)),
                plural(self.attempts, "attempt", "attempts")
            )
        })
    }

    /// Records a success.
    ///
    /// # Returns
    ///
    /// How long the failure lasted, when one was in progress.
    pub fn recover(&mut self) -> Option<Duration> {
        let started = self.started.take()?;

        self.attempts = 0;
        self.last_logged = None;
        Some(started.elapsed())
    }
}

/// How many times a noisy kind of line is written between summaries before the rest are only
/// counted.
pub const LINES_PER_INTERVAL: u64 = 5;

/// Counters for the periodic summary, reset each time it's written.
#[derive(Default)]
pub struct Stats {
    /// Messages from the stream that were new.
    pub stream_messages: AtomicU64,
    /// Messages from the bot that were new.
    pub bot_messages: AtomicU64,
    /// Messages marked deleted from the stream.
    pub stream_deletions: AtomicU64,
    /// Stream entries read, including ones that aren't messages.
    pub stream_entries: AtomicU64,
    /// Stream entries that couldn't be parsed.
    pub invalid_entries: AtomicU64,

    /// Requests the bot sent.
    pub requests: AtomicU64,
    /// Requests that took longer than [`SLOW_REQUEST`].
    pub slow_requests: AtomicU64,
    /// Requests refused because a thread's queue was full.
    pub rejected_requests: AtomicU64,
    /// Requests that failed, including invalid ones.
    pub failed_requests: AtomicU64,
    /// The slowest request since the last summary.
    pub slowest: Mutex<Option<(Duration, &'static str)>>,

    /// Lookups that waited for the stream to catch up.
    pub barrier_waits: AtomicU64,
    /// Lookups that gave up waiting because the stream didn't catch up in time.
    pub barrier_timeouts: AtomicU64,

    /// Bot connections open now. Not reset by summaries.
    pub connections: AtomicU64,
}

/// A request slower than this is logged.
pub const SLOW_REQUEST: Duration = Duration::from_secs(1);

impl Stats {
    pub fn add(counter: &AtomicU64, amount: u64) -> u64 {
        counter.fetch_add(amount, Ordering::Relaxed)
    }

    /// Records a finished request.
    ///
    /// # Returns
    ///
    /// Whether it was slow and should be logged on its own.
    pub fn record_request(&self, operation: &'static str, took: Duration) -> bool {
        Self::add(&self.requests, 1);

        let mut slowest = self.slowest.lock().expect("stats mutex poisoned");
        if slowest.is_none_or(|(slowest, _)| took > slowest) {
            *slowest = Some((took, operation));
        }
        drop(slowest);

        took >= SLOW_REQUEST && Self::add(&self.slow_requests, 1) < LINES_PER_INTERVAL
    }

    /// Takes the counters since the last summary and resets them.
    pub fn take(&self) -> Summary {
        let take = |counter: &AtomicU64| counter.swap(0, Ordering::Relaxed);

        Summary {
            stream_messages: take(&self.stream_messages),
            bot_messages: take(&self.bot_messages),
            stream_deletions: take(&self.stream_deletions),
            stream_entries: take(&self.stream_entries),
            invalid_entries: take(&self.invalid_entries),
            requests: take(&self.requests),
            slow_requests: take(&self.slow_requests),
            rejected_requests: take(&self.rejected_requests),
            failed_requests: take(&self.failed_requests),
            slowest: self.slowest.lock().expect("stats mutex poisoned").take(),
            barrier_waits: take(&self.barrier_waits),
            barrier_timeouts: take(&self.barrier_timeouts),
            connections: self.connections.load(Ordering::Relaxed),
        }
    }
}

/// The counters for one summary.
pub struct Summary {
    pub stream_messages: u64,
    pub bot_messages: u64,
    pub stream_deletions: u64,
    pub stream_entries: u64,
    pub invalid_entries: u64,
    pub requests: u64,
    pub slow_requests: u64,
    pub rejected_requests: u64,
    pub failed_requests: u64,
    pub slowest: Option<(Duration, &'static str)>,
    pub barrier_waits: u64,
    pub barrier_timeouts: u64,
    pub connections: u64,
}

impl Summary {
    /// Describes what happened since the last summary in one line, mentioning problems only when
    /// there were some.
    pub fn describe(&self, interval: Duration) -> String {
        let mut parts = vec![format!(
            "Last {}: stored {} from the stream and {} from the bot, applied {} ({} read)",
            duration(interval),
            plural(self.stream_messages, "message", "messages"),
            count(self.bot_messages),
            plural(self.stream_deletions, "deletion", "deletions"),
            plural(self.stream_entries, "stream entry", "stream entries")
        )];

        let mut requests = format!("served {}", plural(self.requests, "request", "requests"));
        if let Some((slowest, operation)) = self.slowest {
            requests.push_str(&format!(" (slowest {} for {operation})", duration(slowest)));
        }
        parts.push(requests);

        if self.barrier_waits > 0 {
            parts.push(format!(
                "{} for the stream, {} timed out",
                plural(self.barrier_waits, "lookup waited", "lookups waited"),
                count(self.barrier_timeouts)
            ));
        }

        for (amount, singular, plural_form) in [
            (self.slow_requests, "slow request", "slow requests"),
            (
                self.rejected_requests,
                "request rejected because a queue was full",
                "requests rejected because a queue was full",
            ),
            (self.failed_requests, "failed request", "failed requests"),
            (
                self.invalid_entries,
                "invalid stream entry skipped",
                "invalid stream entries skipped",
            ),
        ] {
            if amount > 0 {
                parts.push(plural(amount, singular, plural_form));
            }
        }

        parts.push(if self.connections == 0 {
            "no bot connected".to_owned()
        } else {
            plural(self.connections, "bot connection", "bot connections")
        });

        parts.join("; ") + "."
    }

    /// Whether anything in the summary needs attention.
    pub fn has_problems(&self) -> bool {
        self.slow_requests > 0
            || self.rejected_requests > 0
            || self.failed_requests > 0
            || self.invalid_entries > 0
            || self.barrier_timeouts > 0
            || self.connections == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_timestamps_in_utc() {
        let time = UNIX_EPOCH + Duration::from_millis(1_795_987_114_749);
        assert_eq!(timestamp(time), "2026-11-29T21:18:34.749Z");
        assert_eq!(timestamp(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");

        // A leap day.
        let leap = UNIX_EPOCH + Duration::from_secs(951_782_400);
        assert_eq!(timestamp(leap), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn formats_durations_and_counts() {
        assert_eq!(duration(Duration::from_millis(450)), "450 ms");
        assert_eq!(duration(Duration::from_millis(12_340)), "12.3 s");
        assert_eq!(duration(Duration::from_secs(245)), "4m 05s");
        assert_eq!(duration(Duration::from_secs(7_800)), "2h 10m");
        assert_eq!(count(0), "0");
        assert_eq!(count(999), "999");
        assert_eq!(count(1_234_567), "1,234,567");
        assert_eq!(bytes(512), "512 B");
        assert_eq!(bytes(3_400_000), "3.4 MB");
    }

    #[test]
    fn logs_an_outage_when_it_starts_and_ends() {
        let mut outage = Outage::default();

        assert_eq!(outage.fail().as_deref(), Some("retrying every second"));
        assert_eq!(outage.fail(), None, "a retry within a minute isn't logged");
        assert_eq!(
            Outage::new("checking later").fail().as_deref(),
            Some("checking later")
        );
        assert!(outage.recover().is_some());
        assert_eq!(outage.recover(), None, "recovering twice reports nothing");
        assert_eq!(outage.fail().as_deref(), Some("retrying every second"));
    }

    #[test]
    fn mentions_problems_only_when_there_are_some() {
        let stats = Stats::default();
        Stats::add(&stats.connections, 1);
        Stats::add(&stats.stream_messages, 1_500);
        stats.record_request("get", Duration::from_millis(3));

        let summary = stats.take();
        let line = summary.describe(Duration::from_secs(300));

        assert!(!summary.has_problems());
        assert_eq!(
            line,
            "Last 5m 00s: stored 1,500 messages from the stream and 0 from the bot, applied 0 deletions (0 stream entries read); served 1 request (slowest 3 ms for get); 1 bot connection."
        );

        stats.record_request("cleanup", Duration::from_secs(2));
        let summary = stats.take();

        assert!(summary.has_problems());
        assert!(
            summary
                .describe(Duration::from_secs(60))
                .contains("1 slow request;")
        );
        assert_eq!(summary.stream_messages, 0, "taking resets the counters");
    }
}
