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
