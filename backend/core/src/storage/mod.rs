//! How much each server stores, and when it has to make room.

pub mod queries;

use std::{
    collections::HashMap,
    sync::{Mutex, PoisonError},
};

use jiff::Timestamp;
use repaint_config::tiers::StorageKind;

use crate::{
    app::App,
    error_log::{Problem, Report},
    ids::GuildId,
    settings::GuildSettings,
};

/// How long a server waits before another cleanup of the same kind, in milliseconds.
const PAUSE: i64 = 60_000;

/// What a cleanup may delete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CleanupPlan {
    /// How much may be left, in bytes.
    pub target: i64,
    /// Only what's older goes, or everything may.
    pub created_before: Option<Timestamp>,
    /// Whether newer things go too when the older ones aren't enough.
    pub takes_newer: bool,
}

/// Decides when servers' cleanup rules run.
#[derive(Default)]
pub struct CleanupRules {
    known: Mutex<HashMap<(GuildId, StorageKind), Cleanup>>,
}

#[derive(Default)]
struct Cleanup {
    /// In milliseconds since 1970.
    last_run: i64,
    /// What was left after a cleanup that couldn't free enough. Until that changes, another
    /// wouldn't either.
    stuck_at: Option<i64>,
}

impl GuildSettings {
    pub fn storage_quota(&self, kind: StorageKind) -> i64 {
        self.limit(kind.quota())
    }

    pub fn is_storage_full(&self, kind: StorageKind, used: i64) -> bool {
        used >= self.storage_quota(kind)
    }
}

impl CleanupRules {
    /// Gets what a server's rule wants deleted now, if anything. That counts as a run.
    pub fn plan(
        &self,
        settings: &GuildSettings,
        kind: StorageKind,
        used: i64,
    ) -> Option<CleanupPlan> {
        let rules = &settings.data.storage.cleanup;
        let rule = match kind {
            StorageKind::Messages => &rules.messages,
            StorageKind::Transcripts => &rules.transcripts,
            StorageKind::Media => &rules.media,
            StorageKind::Detection => &rules.detection,
        };
        let part = |percent: i64| settings.storage_quota(kind) as f64 * percent as f64 / 100.0;
        if !rule.enabled || (used as f64) < part(rule.trigger_percent) {
            return None;
        }

        let now = Timestamp::now().as_millisecond();
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        let cleanup = known.entry((settings.id, kind)).or_default();
        if now - cleanup.last_run < PAUSE || cleanup.stuck_at == Some(used) {
            return None;
        }
        cleanup.last_run = now;
        let cutoff = rule.older_than_ms.map(|age| now - age);
        Some(CleanupPlan {
            target: part(rule.target_percent) as i64,
            created_before: cutoff.and_then(|cutoff| Timestamp::from_millisecond(cutoff).ok()),
            takes_newer: rule.bypass_overflow,
        })
    }

    /// Notes how much a cleanup left.
    pub fn finish(&self, guild_id: GuildId, kind: StorageKind, left: i64, target: i64) {
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        let cleanup = known.entry((guild_id, kind)).or_default();
        cleanup.stuck_at = (left > target).then_some(left);
    }
}

impl App {
    /// Notes in a server's error log that nothing more of a kind can be stored.
    pub fn report_full_storage(&self, guild_id: GuildId, kind: StorageKind) {
        let name = kind.quota().definition().label.to_lowercase();
        let operation = format!("Store new {name}.");
        self.errors
            .record(Report::new(guild_id, Problem::StorageFull, &operation));
    }
}
