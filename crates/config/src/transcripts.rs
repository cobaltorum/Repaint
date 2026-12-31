//! Copies of messages kept with the actions that removed them.

use crate::rules::{int, settings, switch};

settings! {
    pub struct Transcripts {
        pub enabled: bool = switch(true),

        /// How many days they can be opened for. Without a number they're kept as long as the
        /// plan allows.
        pub retention_days: Option<i64> = int().between(7, 365).or_null(),
    }
}
