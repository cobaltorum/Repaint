//! Reminders that something has waited too long for review.

use crate::rules::{ids, int, settings, switch};

settings! {
    pub struct Reminder {
        pub enabled: bool = switch(false),

        /// How long the oldest one must have waited, in milliseconds.
        pub after_ms: i64 = int().between(300_000, 604_800_000).default(3_600_000),

        /// The shortest time between two reminders, in milliseconds.
        pub repeat_ms: i64 = int().between(900_000, 604_800_000).default(21_600_000),

        pub mention_roles: Vec<String> = ids().at_most(10).or_empty(),
    }
}
