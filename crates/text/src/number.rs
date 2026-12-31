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
    let text = crate::trim(text);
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
