//! Durations as people type them, such as `7d` or `2 weeks`.

use crate::{length, trim};

const SECOND: f64 = 1_000.0;
const MINUTE: f64 = 60.0 * SECOND;
const HOUR: f64 = 60.0 * MINUTE;
const DAY: f64 = 24.0 * HOUR;
const WEEK: f64 = 7.0 * DAY;
const YEAR: f64 = 365.25 * DAY;

/// The longest duration with a unit that's read.
const MAX_LENGTH: usize = 100;

/// Reads a duration in milliseconds, such as `7d`, `5h`, or `30m`. A bare number is in seconds.
///
/// Returns nothing when the text isn't one duration, or it's negative. The result can hold part of
/// a millisecond.
pub fn parse_duration(text: &str) -> Option<f64> {
    let text = trim(text);

    if is_plain_number(text) {
        return finite(text.parse::<f64>().ok()? * SECOND);
    }
    if length(text) > MAX_LENGTH {
        return None;
    }

    let number_end = text
        .find(|character: char| !character.is_ascii_digit() && character != '.')
        .unwrap_or(text.len());
    let (number, unit) = text.split_at(number_end);

    // At most one point, and always a digit after it: `.5h` is a duration and `5.h` isn't.
    if !number.ends_with(|character: char| character.is_ascii_digit())
        || number.matches('.').count() > 1
    {
        return None;
    }

    finite(number.parse::<f64>().ok()? * unit_milliseconds(unit.trim_start_matches(' '))?)
}

/// Whether text means that something never ends, such as `permanent` or `never`.
pub fn is_permanent(text: &str) -> bool {
    [
        "permanent",
        "perm",
        "p",
        "infinity",
        "inf",
        "forever",
        "never",
    ]
    .iter()
    .any(|word| text.eq_ignore_ascii_case(word))
}

/// Writes a duration in its largest whole unit, up to days, such as `2 hours`.
pub fn format_duration(milliseconds: f64) -> String {
    let size = milliseconds.abs();

    for (unit, name) in [
        (DAY, "day"),
        (HOUR, "hour"),
        (MINUTE, "minute"),
        (SECOND, "second"),
    ] {
        if size >= unit {
            // JavaScript rounds halves up, even below zero.
            let count = (milliseconds / unit + 0.5).floor();
            let plural = if size >= unit * 1.5 { "s" } else { "" };

            return format!("{count} {name}{plural}");
        }
    }

    format!("{milliseconds} ms")
}

/// Whether text is only digits, with an optional fraction.
fn is_plain_number(text: &str) -> bool {
    let is_digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());

    match text.split_once('.') {
        Some((whole, fraction)) => is_digits(whole) && is_digits(fraction),
        None => is_digits(text),
    }
}

fn unit_milliseconds(unit: &str) -> Option<f64> {
    Some(match unit.to_ascii_lowercase().as_str() {
        "" | "ms" | "msec" | "msecs" | "millisecond" | "milliseconds" => 1.0,
        "s" | "sec" | "secs" | "second" | "seconds" => SECOND,
        "m" | "min" | "mins" | "minute" | "minutes" => MINUTE,
        "h" | "hr" | "hrs" | "hour" | "hours" => HOUR,
        "d" | "day" | "days" => DAY,
        "w" | "week" | "weeks" => WEEK,
        "y" | "yr" | "yrs" | "year" | "years" => YEAR,
        _ => return None,
    })
}

fn finite(milliseconds: f64) -> Option<f64> {
    milliseconds.is_finite().then_some(milliseconds)
}
