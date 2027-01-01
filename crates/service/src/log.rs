//! Log lines meant to be read when something's wrong: a UTC timestamp, a level, and a sentence
//! that says what happened and what the service is doing about it.
//!
//! Repeating failures, such as Redis being down, are logged when they start, about once a minute
//! while they last, and when they end, instead of on every retry.

use std::{
    borrow::Cow,
    fmt,
    sync::OnceLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

/// A line that was just written.
pub struct Line<'a> {
    pub time: SystemTime,
    pub level: Level,
    pub message: &'a str,
    /// What users are told to mention when they report the problem.
    pub id: Option<&'a str>,
}

type Listener = Box<dyn Fn(&Line<'_>) + Send + Sync>;

static LISTENER: OnceLock<Listener> = OnceLock::new();

/// Also hands every line to this from now on. Only the first call counts.
pub fn listen(listener: impl Fn(&Line<'_>) + Send + Sync + 'static) {
    let _ = LISTENER.set(Box::new(listener));
}

/// Writes one line to standard error, which Docker and Dokploy collect.
pub fn write(level: Level, message: fmt::Arguments<'_>) {
    write_line(level, message, None);
}

/// Writes an error that users can mention by its ID.
pub fn write_error(id: &str, message: fmt::Arguments<'_>) {
    write_line(Level::Error, message, Some(id));
}

fn write_line(level: Level, message: fmt::Arguments<'_>, id: Option<&str>) {
    let message = message.to_string();
    let message = &hide_webhook_tokens(&message);
    let time = SystemTime::now();
    let name = match level {
        Level::Info => "INFO ",
        Level::Warn => "WARN ",
        Level::Error => "ERROR",
    };

    let shown_id = id.map(|id| format!(" (ID {id})")).unwrap_or_default();
    eprintln!("{} {name} {message}{shown_id}", timestamp(time));

    if let Some(listener) = LISTENER.get() {
        listener(&Line {
            time,
            level,
            message,
            id,
        });
    }
}

/// Takes the tokens out of the addresses of webhooks and interactions, since anyone who has one
/// can post with it.
pub fn hide_webhook_tokens(text: &str) -> Cow<'_, str> {
    const START: &str = "/webhooks/";
    if !text.contains(START) {
        return text.into();
    }

    let mut parts = text.split(START);
    let mut hidden = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        hidden += START;
        let secret = part.split_once('/').filter(|(id, _)| {
            (17..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
        });
        let Some((id, rest)) = secret else {
            hidden += part;
            continue;
        };

        let is_token =
            |character: char| character.is_ascii_alphanumeric() || "_.-".contains(character);
        let after = rest.trim_start_matches(is_token);
        hidden += id;
        hidden += if after.len() < rest.len() {
            "/[REDACTED]"
        } else {
            "/"
        };
        hidden += after;
    }

    hidden.into()
}

/// Writes a line at this level.
#[macro_export]
macro_rules! info {
    ($($argument:tt)*) => { $crate::log::write($crate::log::Level::Info, format_args!($($argument)*)) };
}

/// Writes a line at this level.
#[macro_export]
macro_rules! warning {
    ($($argument:tt)*) => { $crate::log::write($crate::log::Level::Warn, format_args!($($argument)*)) };
}

/// Writes a line at this level.
#[macro_export]
macro_rules! error {
    ($($argument:tt)*) => { $crate::log::write($crate::log::Level::Error, format_args!($($argument)*)) };
}

/// Formats a time as UTC with milliseconds, such as `2026-11-29T21:31:00.123Z`.
pub fn timestamp(time: SystemTime) -> String {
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

/// How many times a noisy kind of line is written between summaries before the rest are only
/// counted.
pub const LINES_PER_INTERVAL: u64 = 5;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_timestamps_in_utc() {
        let time = UNIX_EPOCH + Duration::from_millis(1_795_987_114_749);
        assert_eq!(timestamp(time), "2026-11-29T21:18:34.749Z");
        assert_eq!(timestamp(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn hides_webhook_tokens() {
        let id = "500000000000000001";
        let text = format!(
            "https://discord.com/api/webhooks/{id}/a_b-C.9/messages/1, /webhooks/{id}/x and /webhooks/1/y"
        );
        assert_eq!(
            hide_webhook_tokens(&text),
            format!(
                "https://discord.com/api/webhooks/{id}/[REDACTED]/messages/1, /webhooks/{id}/[REDACTED] and /webhooks/1/y"
            )
        );
    }
}
