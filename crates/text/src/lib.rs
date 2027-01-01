//! Reads and writes text exactly as the dashboard's JavaScript does, so both agree on what a
//! server owner typed. Also finds the words and regular expressions they write, within limits that
//! keep one pattern from slowing everyone down.

pub mod automod;
pub mod disguises;
mod matcher;

pub use matcher::{
    MatchOptions, Pattern, PatternCaptures, PatternError, PatternGroup, PatternMatch, PatternSet,
    WordMatcher,
};

/// How long JavaScript says text is: in UTF-16 units, which is also how Discord counts limits.
/// Most emoji count as two.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Whether JavaScript counts a character as whitespace, both in `trim` and in a pattern's `\s`.
pub fn is_whitespace(character: char) -> bool {
    // Rust counts U+0085 as whitespace and U+FEFF as text. JavaScript does the opposite.
    character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
}

/// Removes the whitespace JavaScript's `trim` removes from both ends.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_whitespace)
}

// Durations as people type them, such as `7d` or `2 weeks`.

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

/// Writes a number the way JavaScript's `String` does, such as `18.42`, `42` or `1e+21`.
pub fn format_number(number: f64) -> String {
    if number == 0.0 {
        return "0".to_owned();
    }
    if !number.is_finite() {
        return if number.is_nan() {
            "NaN"
        } else if number > 0.0 {
            "Infinity"
        } else {
            "-Infinity"
        }
        .to_owned();
    }

    // Both languages pick the same shortest digits, but only JavaScript switches to an exponent.
    if (1e-6..1e21).contains(&number.abs()) {
        return number.to_string();
    }

    let text = format!("{number:e}");

    if text.contains("e-") {
        text
    } else {
        text.replace('e', "e+")
    }
}

/// Reads a number the way JavaScript's `Number` does, such as `" 1e3 "`, `.5` or `0xff`. Text that
/// is empty, or that stands for something infinite, isn't a number.
pub fn parse_number(text: &str) -> Option<f64> {
    let text = trim(text);
    for (prefixes, base) in [(["0x", "0X"], 16), (["0o", "0O"], 8), (["0b", "0B"], 2)] {
        if let Some(digits) = prefixes.iter().find_map(|prefix| text.strip_prefix(prefix)) {
            if digits.is_empty() {
                return None;
            }

            return digits
                .chars()
                .try_fold(0.0, |number, digit| {
                    Some(number * f64::from(base) + f64::from(digit.to_digit(base)?))
                })
                .filter(|number: &f64| number.is_finite());
        }
    }

    // Rust also reads words such as "inf" and "NaN".
    let is_plain = |character: char| character.is_ascii_digit() || "+-.eE".contains(character);

    text.chars()
        .all(is_plain)
        .then(|| text.parse().ok())
        .flatten()
        .filter(|number: &f64| number.is_finite())
}

/// Cuts text that's longer than a limit, without a note.
pub fn cut(text: &str, limit: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(limit).collect();
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod tests {
    use super::parse_number;

    #[test]
    fn reads_numbers_like_javascript() {
        for (text, number) in [
            (" 1e3\u{feff}", Some(1_000.0)),
            (".5", Some(0.5)),
            ("5.", Some(5.0)),
            ("+5", Some(5.0)),
            ("-0x10", None),
            ("0XfF", Some(255.0)),
            ("0b102", None),
            ("0x", None),
            ("", None),
            (".", None),
            ("1e999", None),
            ("inf", None),
            ("1_000", None),
        ] {
            assert_eq!(parse_number(text), number, "{text:?}");
        }
    }
}
