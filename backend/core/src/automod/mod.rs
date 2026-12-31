//! A server's own rules: what they check, and what they do about a match.

mod actions;
mod messages;
mod names;
mod native;
mod rules;
#[cfg(test)]
mod tests;

use std::io;

use repaint_automod::Threads;
use repaint_text::length;

use crate::{
    error_log::Problem,
    ids::{GuildId, UserId},
    recent::Recent,
    text::cut,
};
use actions::{Context, Step, Subject, summary};
pub use names::is_blocked;
pub use native::Execution;
pub use rules::ServerRules;

/// The most of a match or message that messages show.
const MAX_SHOWN: usize = 1_000;

/// What one of a rule's triggers found.
pub struct Match {
    /// What settings call the trigger.
    pub kind: String,
    pub value: String,
}

pub struct Automod {
    threads: Threads,
    /// When each member was last acted on for one of Discord's own rules.
    native: Recent<(GuildId, String, UserId)>,
    /// Which names each rule has already dealt with.
    handled_names: Recent<(GuildId, UserId, String, String)>,
    /// What's been put in servers' error logs, since a busy server would fill its own.
    problems: Recent<(GuildId, Problem, Option<String>)>,
    failures: Recent<()>,
}

impl Automod {
    /// Starts the threads that check messages.
    pub fn start() -> io::Result<Self> {
        Ok(Self {
            threads: Threads::start(None)?,
            native: Recent::new(10_000),
            handled_names: Recent::new(10_000),
            problems: Recent::new(1_000),
            failures: Recent::new(1),
        })
    }
}

/// Gets the start of something long, for messages.
fn start(text: &str) -> String {
    if length(text) <= MAX_SHOWN {
        return text.to_owned();
    }
    format!("{}…", cut(text, MAX_SHOWN - 1))
}
