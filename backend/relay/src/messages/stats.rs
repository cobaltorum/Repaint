//! What the messages half did lately, for a line in the log now and then.

use std::{
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use repaint_service::log::{LINES_PER_INTERVAL, count, duration, plural};

/// Counters for the periodic summary, reset each time it's written.
#[derive(Default)]
pub struct Stats {
    /// Messages from Discord that were new.
    pub discord_messages: AtomicU64,
    /// Messages the core fetched itself that were new.
    pub core_messages: AtomicU64,
    /// Messages Discord said were deleted.
    pub deletions: AtomicU64,
    /// Stream entries that couldn't be parsed.
    pub invalid_entries: AtomicU64,

    /// Requests the core sent.
    pub requests: AtomicU64,
    /// Requests that took longer than [`SLOW_REQUEST`].
    pub slow_requests: AtomicU64,
    /// Requests refused because a shard's queue was full.
    pub rejected_requests: AtomicU64,
    /// Requests that failed, including invalid ones.
    pub failed_requests: AtomicU64,
    /// The slowest request since the last summary.
    pub slowest: Mutex<Option<(Duration, &'static str)>>,

    /// Requests that waited for a shard to catch up.
    pub waits: AtomicU64,
    /// Requests answered before their shard had caught up.
    pub timeouts: AtomicU64,

    /// Connections from the core open now. Not reset by summaries.
    pub connections: AtomicU64,
}

/// A request slower than this is logged.
pub const SLOW_REQUEST: Duration = Duration::from_secs(1);

impl Stats {
    pub fn add(counter: &AtomicU64, amount: u64) -> u64 {
        counter.fetch_add(amount, Ordering::Relaxed)
    }

    /// Records a finished request.
    ///
    /// # Returns
    ///
    /// Whether it was slow and should be logged on its own.
    pub fn record_request(&self, operation: &'static str, took: Duration) -> bool {
        Self::add(&self.requests, 1);

        let mut slowest = self.slowest.lock().unwrap_or_else(PoisonError::into_inner);
        if slowest.is_none_or(|(slowest, _)| took > slowest) {
            *slowest = Some((took, operation));
        }
        drop(slowest);

        took >= SLOW_REQUEST && Self::add(&self.slow_requests, 1) < LINES_PER_INTERVAL
    }

    /// Takes the counters since the last summary and resets them.
    pub fn take(&self) -> Summary {
        let take = |counter: &AtomicU64| counter.swap(0, Ordering::Relaxed);

        Summary {
            discord_messages: take(&self.discord_messages),
            core_messages: take(&self.core_messages),
            deletions: take(&self.deletions),
            invalid_entries: take(&self.invalid_entries),
            requests: take(&self.requests),
            slow_requests: take(&self.slow_requests),
            rejected_requests: take(&self.rejected_requests),
            failed_requests: take(&self.failed_requests),
            slowest: self
                .slowest
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take(),
            waits: take(&self.waits),
            timeouts: take(&self.timeouts),
            connections: self.connections.load(Ordering::Relaxed),
        }
    }
}

/// The counters for one summary.
pub struct Summary {
    pub discord_messages: u64,
    pub core_messages: u64,
    pub deletions: u64,
    pub invalid_entries: u64,
    pub requests: u64,
    pub slow_requests: u64,
    pub rejected_requests: u64,
    pub failed_requests: u64,
    pub slowest: Option<(Duration, &'static str)>,
    pub waits: u64,
    pub timeouts: u64,
    pub connections: u64,
}

impl Summary {
    /// Describes what happened since the last summary in one line, mentioning problems only when
    /// there were some.
    pub fn describe(&self, interval: Duration) -> String {
        let mut parts = vec![format!(
            "Last {}: stored {} from Discord and {} from the core, applied {}",
            duration(interval),
            plural(self.discord_messages, "message", "messages"),
            count(self.core_messages),
            plural(self.deletions, "deletion", "deletions")
        )];

        let mut requests = format!("served {}", plural(self.requests, "request", "requests"));
        if let Some((slowest, operation)) = self.slowest {
            requests.push_str(&format!(" (slowest {} for {operation})", duration(slowest)));
        }
        parts.push(requests);

        if self.waits > 0 {
            parts.push(format!(
                "{} for a shard to catch up, {} gave up",
                plural(self.waits, "request waited", "requests waited"),
                count(self.timeouts)
            ));
        }

        for (amount, singular, plural_form) in [
            (self.slow_requests, "slow request", "slow requests"),
            (
                self.rejected_requests,
                "request rejected because a queue was full",
                "requests rejected because a queue was full",
            ),
            (self.failed_requests, "failed request", "failed requests"),
            (
                self.invalid_entries,
                "invalid stream entry skipped",
                "invalid stream entries skipped",
            ),
        ] {
            if amount > 0 {
                parts.push(plural(amount, singular, plural_form));
            }
        }

        parts.push(if self.connections == 0 {
            "the core isn't connected".to_owned()
        } else {
            plural(self.connections, "connection", "connections")
        });

        parts.join("; ") + "."
    }

    /// Whether anything in the summary needs attention.
    pub fn has_problems(&self) -> bool {
        self.slow_requests > 0
            || self.rejected_requests > 0
            || self.failed_requests > 0
            || self.invalid_entries > 0
            || self.timeouts > 0
            || self.connections == 0
    }
}
