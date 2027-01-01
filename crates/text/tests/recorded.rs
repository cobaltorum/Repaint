//! Holds the crate to what the TypeScript version answered. See record.ts.

use repaint_text::{format_duration, is_permanent, parse_duration};
use serde::Deserialize;

#[derive(Deserialize)]
struct Recorded {
    parsed: Vec<(String, Option<f64>)>,
    formatted: Vec<(f64, String)>,
    permanent: Vec<(String, bool)>,
}

#[test]
fn matches_the_typescript_version() {
    let recorded: Recorded = serde_json::from_str(include_str!("recorded.json")).unwrap();

    for (text, expected) in &recorded.parsed {
        assert_eq!(parse_duration(text), *expected, "parsing {text:?}");
    }

    for (milliseconds, expected) in &recorded.formatted {
        assert_eq!(format_duration(*milliseconds), *expected, "{milliseconds}");
    }

    for (text, expected) in &recorded.permanent {
        assert_eq!(is_permanent(text), *expected, "{text:?}");
    }
}
