//! Making room before a server's storage fills up.

use serde_json::{Value, json};

use crate::actions::at;
use crate::rules::{Rule, Settings, boolean, int, settings};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

settings! {
    pub struct Storage {
        pub cleanup: Cleanup = Cleanup::rule().filled(),
    }

    pub struct Cleanup {
        /// On to start with, since many features read stored messages.
        pub messages: CleanupRule = cleanup(true, 80, None),
        /// Transcripts go whole, with their media.
        pub transcripts: CleanupRule = cleanup(false, 75, Some(30 * DAY)),
        pub media: CleanupRule = cleanup(false, 75, Some(30 * DAY)),
        /// Never removes open cases. On to start with, since detection stops recording signals
        /// once its storage is full.
        pub detection: CleanupRule = cleanup(true, 75, None),
    }

    pub struct CleanupRule {
        pub enabled: bool = boolean(),
        /// How full storage is when a cleanup starts, in percent.
        pub trigger_percent: i64 = int().between(50, 99),
        /// How full it is when a cleanup stops.
        pub target_percent: i64 = int().between(0, 95),
        /// Only older items are deleted, in milliseconds.
        pub older_than_ms: Option<i64> = int().between(HOUR, 365 * DAY).nullable(),
        /// Whether newer ones go too when the older ones aren't enough.
        pub bypass_overflow: bool = boolean(),
    }
}

fn cleanup(enabled: bool, target_percent: i64, older_than_ms: Option<i64>) -> Rule {
    CleanupRule::rule()
        .refine_at(
            |rule: &Value| rule["target_percent"].as_f64() < rule["trigger_percent"].as_f64(),
            at!["target_percent"],
            "Clean down to a lower percentage than the one cleanup starts at.",
        )
        .default(json!({
            "enabled": enabled,
            "trigger_percent": 90,
            "target_percent": target_percent,
            "older_than_ms": older_than_ms,
            "bypass_overflow": false,
        }))
}
