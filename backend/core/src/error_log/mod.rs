//! Each server's error log, which tells its owner what went wrong and how to fix it. The same
//! problem on the same day is one entry with a count.

mod problems;
mod queries;

use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use jiff::Timestamp;
use repaint_database::Database;
use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};
use sha2::{Digest, Sha256};
use tokio::{sync::Notify, time};
use twilight_model::id::{Id, marker::GenericMarker};

use crate::ids::{ChannelId, GuildId};
pub use problems::Problem;
use queries::NewEntry;

/// The most entries waiting to be saved.
const MAX_WAITING: usize = 1_000;

/// The most entries saved at once.
const BATCH: usize = 100;

/// How long entries are gathered before they're saved together.
const GATHER_FOR: Duration = Duration::from_millis(250);

const RETRY_DELAY: Duration = Duration::from_secs(5);

/// What went wrong, and where.
#[derive(Clone, Copy, Debug)]
pub struct Report<'a> {
    pub guild_id: GuildId,
    pub problem: Problem,
    /// What Repaint was doing, as a sentence.
    pub operation: &'a str,
    pub channel_id: Option<ChannelId>,
    /// The user, message or role it was about.
    pub target_id: Option<Id<GenericMarker>>,
    pub response_key: Option<&'a str>,
    pub rule_id: Option<&'a str>,
}

impl<'a> Report<'a> {
    pub fn new(guild_id: GuildId, problem: Problem, operation: &'a str) -> Self {
        Self {
            guild_id,
            problem,
            operation,
            channel_id: None,
            target_id: None,
            response_key: None,
            rule_id: None,
        }
    }
}

/// The error logs of every server.
pub struct ErrorLog {
    database: Database,
    /// Entries that aren't saved yet, by their ID.
    waiting: Mutex<HashMap<String, NewEntry>>,
    arrived: Notify,
    /// Held while entries are saved, so flushing also waits for a save that's under way.
    saving: tokio::sync::Mutex<()>,
    outage: Mutex<Outage>,
    is_logged: bool,
}

impl ErrorLog {
    /// # Arguments
    ///
    /// * `is_logged` - Whether entries are also written to Repaint's own log.
    pub fn new(database: Database, is_logged: bool) -> Self {
        Self {
            database,
            waiting: Mutex::default(),
            arrived: Notify::new(),
            saving: tokio::sync::Mutex::default(),
            outage: Mutex::new(Outage::new("trying again every 5 seconds")),
            is_logged,
        }
    }

    /// Adds a problem to its server's log. It's saved a moment later.
    ///
    /// # Returns
    ///
    /// The entry's ID.
    pub fn record(&self, report: Report<'_>) -> String {
        let entry = NewEntry::new(&report, Timestamp::now());
        let id = entry.id.clone();
        if self.is_logged {
            warning!(
                "Server {}: {} ({}, entry {id}).",
                report.guild_id,
                report.problem.title(),
                report.problem.code()
            );
        }

        let mut waiting = lock(&self.waiting);
        if let Some(known) = waiting.get_mut(&id) {
            known.occurrences += 1;
            known.last_seen_at = entry.last_seen_at;
        } else if waiting.len() < MAX_WAITING {
            waiting.insert(id.clone(), entry);
        } else {
            drop(waiting);
            self.report_failure("too many entries are waiting");
            return id;
        }
        self.arrived.notify_one();
        id
    }

    /// Saves entries as they arrive, for as long as the program runs.
    pub async fn run(&self) {
        loop {
            self.arrived.notified().await;
            time::sleep(GATHER_FOR).await;
            while !self.flush().await {
                time::sleep(RETRY_DELAY).await;
            }
        }
    }

    /// Saves every entry that's waiting.
    ///
    /// # Returns
    ///
    /// Whether that worked. If not, the entries still wait.
    pub async fn flush(&self) -> bool {
        let _saving = self.saving.lock().await;

        let mut remaining = lock(&self.waiting).len();
        while remaining > 0 {
            let batch: Vec<NewEntry> = {
                let mut waiting = lock(&self.waiting);
                let ids: Vec<_> = waiting.keys().take(remaining.min(BATCH)).cloned().collect();
                ids.iter().filter_map(|id| waiting.remove(id)).collect()
            };
            if batch.is_empty() {
                break;
            }
            remaining -= batch.len();

            if let Err(error) = queries::save(&self.database, &batch).await {
                self.put_back(batch);
                self.report_failure(&error.to_string());
                return false;
            }
        }

        if let Some(lasted) = lock(&self.outage).recover() {
            info!(
                "Servers' error logs are saved again after {}.",
                log::duration(lasted)
            );
        }
        true
    }

    /// Returns entries that weren't saved, joined with what arrived since.
    fn put_back(&self, batch: Vec<NewEntry>) {
        let mut waiting = lock(&self.waiting);
        for mut entry in batch {
            if let Some(newer) = waiting.remove(&entry.id) {
                entry.occurrences += newer.occurrences;
                entry.last_seen_at = newer.last_seen_at;
            }
            waiting.insert(entry.id.clone(), entry);
        }
    }

    fn report_failure(&self, problem: &str) {
        if let Some(progress) = lock(&self.outage).fail() {
            warning!("Servers' error logs can't be saved ({problem}); {progress}.");
        }
    }
}

impl NewEntry {
    fn new(report: &Report<'_>, now: Timestamp) -> Self {
        let guild_id = report.guild_id.to_string();
        let operation: String = without_links(report.operation).chars().take(300).collect();
        let code = report.problem.code();
        let channel_id = report.channel_id.map(|id| id.to_string());
        let target_id = report.target_id.map(|id| id.to_string());
        let response_key = report.response_key.map(|key| keep(key, "_.:-", 128));
        let rule_id = report.rule_id.map(|id| keep(id, "_-", 64));
        let day = now.strftime("%Y-%m-%d").to_string();

        // The TypeScript version hashes the same text, so both count toward the same entry.
        let identity = serde_json::json!([
            guild_id,
            operation,
            code,
            channel_id,
            target_id,
            response_key,
            rule_id,
            day
        ]);
        let hash = Sha256::digest(identity.to_string());
        let id = hash[..16]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();

        Self {
            id,
            guild_id,
            title: report.problem.title(),
            description: report.problem.description(),
            solution: report.problem.solution(),
            operation,
            code,
            channel_id,
            target_id,
            response_key,
            rule_id,
            occurrences: 1,
            first_seen_at: now,
            last_seen_at: now,
        }
    }
}

/// Takes links out of a text, since a webhook's holds its token.
fn without_links(text: &str) -> String {
    let lowercase = text.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut position = 0;

    while let Some(found) = lowercase[position..].find("http") {
        let start = position + found;
        let link = &lowercase[start..];
        let end = link
            .find(repaint_text::is_whitespace)
            .map_or(text.len(), |length| start + length);
        let scheme = ["https://", "http://"]
            .into_iter()
            .find(|scheme| link.starts_with(scheme));

        result.push_str(&text[position..start]);
        match scheme {
            Some(scheme) if start + scheme.len() < end => {
                result.push_str("[URL]");
                position = end;
            }
            _ => {
                result.push_str(&text[start..start + 4]);
                position = start + 4;
            }
        }
    }
    result + &text[position..]
}

/// Keeps a name's letters, digits and the given marks.
fn keep(name: &str, marks: &str, most: usize) -> String {
    name.chars()
        .filter(|character| character.is_ascii_alphanumeric() || marks.contains(*character))
        .take(most)
        .collect()
}

// Nothing panics halfway through a change, so what a poisoned lock holds is still right.
fn lock<Value>(mutex: &Mutex<Value>) -> MutexGuard<'_, Value> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_links_out() {
        let text = "Send to HTTPS://discord.com/api/webhooks/1/secret, then http:// and httpd. ä";
        assert_eq!(
            without_links(text),
            "Send to [URL] then http:// and httpd. ä"
        );
        assert_eq!(without_links("see http://a"), "see [URL]");
    }

    #[test]
    fn gives_entries_the_ids_the_typescript_version_does() {
        let mut report = Report::new(
            Id::new(123_456_789_012_345_678),
            Problem::ResponseShortened,
            "Send a \"response\" to https://example.com/x",
        );
        report.response_key = Some("mute.done !");
        let now = "2026-12-31T23:59:59.999Z".parse().unwrap();

        let entry = NewEntry::new(&report, now);
        assert_eq!(entry.response_key.as_deref(), Some("mute.done"));
        assert_eq!(entry.id, "801fe66d0018b9f8b5320abcfd2f5c2e");
    }
}
