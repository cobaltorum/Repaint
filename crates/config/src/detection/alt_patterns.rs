//! Patterns that find linked accounts in messages, such as a verification bot saying that one
//! account is an alt of another.

use repaint_pattern::{MatchOptions, Pattern};

use crate::actions::is_unique_by;
use crate::rules::{Rule, Settings, id, ids, list, settings, switch, text};

settings! {
    pub struct AltPattern {
        /// Kept with the links it finds.
        pub id: String = text().pattern(r"^[a-z0-9][a-z0-9_-]{0,31}$"),
        pub name: String = text().trim().at_least(1).at_most(80),
        /// Groups named `main` and `alt` say which account is which.
        pub pattern: String = text().at_least(1).at_most(1_024),
        /// The bots, webhooks or moderators whose messages it reads.
        pub senders: Vec<String> = ids()
            .at_least(1)
            .or("Name who sends the messages it reads.")
            .at_most(25),
        /// The only channel it reads, with its threads.
        pub channel_id: Option<String> = id().or_null(),
        pub enabled: bool = switch(true),
    }
}

pub(super) fn alt_patterns() -> Rule {
    list(AltPattern::rule())
        .at_most(20)
        .refine(
            |patterns| is_unique_by(patterns, "id"),
            "Give every alt pattern its own ID.",
        )
        .or_empty()
}

/// Finds a pattern that can't run. It's checked when settings are saved, so saved ones always load.
pub fn find_alt_pattern_problem(patterns: &[AltPattern]) -> Option<String> {
    let broken = patterns
        .iter()
        .find(|found| Pattern::new(&found.pattern, MatchOptions::default()).is_err())?;
    Some(format!(
        "The alt pattern \"{}\" isn't a regular expression Repaint can run. Look-arounds and backreferences aren't supported, and very large expressions are refused.",
        broken.name
    ))
}
