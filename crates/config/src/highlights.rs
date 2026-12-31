//! Messages that tell members when a word they follow comes up.

use repaint_responses::Object;

use crate::actions::{deletion_delay, template};
use crate::rules::{int, settings, switch};
use crate::tiers::Limit;

settings! {
    pub struct Highlights {
        pub enabled: bool = switch(false),

        /// How many patterns one member can have.
        pub max_patterns: i64 = int()
            .positive()
            .most(Limit::HighlightPatterns.ceiling() as f64)
            .default(15),

        /// The shortest time between two notifications caused by the same author.
        pub notification_cooldown_ms: i64 = deletion_delay().default(15_000),
    }

    /// What a member changed about their own notifications.
    pub struct HighlightNotification {
        pub enabled: bool = switch(true),
        /// Repaint's own message when it's missing.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub template: Option<Object> = template().optional(),
    }
}
