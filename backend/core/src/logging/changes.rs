//! Compares settings before and after an event, for logs that people read.

use repaint_responses::Object;

use crate::{text::shorten, variables::object};

/// The most text a message's variable has, and the short version of it, which fits in the field of
/// an embed.
const MAX_LENGTH: usize = 1_500;
pub const SHORT_LENGTH: usize = 1_024;

const UNKNOWN: &str = "Previous values unavailable.";

/// Settings by the names people see, in order.
pub type Values = Vec<(&'static str, String)>;

/// Lists settings.
pub fn describe(values: Option<&Values>) -> String {
    let Some(values) = values else {
        return UNKNOWN.to_owned();
    };
    let lines: Vec<_> = values
        .iter()
        .map(|(name, value)| format!("**{name}:** {value}"))
        .collect();
    shorten(&lines.join("\n"), MAX_LENGTH)
}

/// Lists what's different.
pub fn differences(before: Option<&Values>, after: Option<&Values>) -> String {
    let (Some(before), Some(after)) = (before, after) else {
        return UNKNOWN.to_owned();
    };
    fn find<'a>(values: &'a Values, name: &str) -> Option<&'a str> {
        let mut values = values.iter();
        let found = values.find(|(known, _)| *known == name)?;
        Some(&found.1)
    }
    let new = after
        .iter()
        .filter(|(name, _)| find(before, name).is_none());
    let lines: Vec<_> = before
        .iter()
        .chain(new)
        .map(|(name, _)| (name, find(before, name), find(after, name)))
        .filter(|(_, before, after)| before != after)
        .map(|(name, before, after)| {
            let text = |value: Option<&str>| shorten(value.unwrap_or("None"), MAX_LENGTH);
            format!("**{name}:** {} → {}", text(before), text(after))
        })
        .collect();
    shorten(&lines.join("\n"), MAX_LENGTH)
}

/// Describes a change for messages.
pub fn change_variables(before: Option<&Values>, after: Option<&Values>) -> Object {
    let changes = differences(before, after);
    let (before, after) = (describe(before), describe(after));
    object!({
        "before_short": shorten(&before, SHORT_LENGTH),
        "before": before,
        "after_short": shorten(&after, SHORT_LENGTH),
        "after": after,
        "changes": changes,
    })
}

pub fn yes_or_no(value: bool) -> String {
    if value { "Yes" } else { "No" }.to_owned()
}
