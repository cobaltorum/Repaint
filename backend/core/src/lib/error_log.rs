//! Each server's error log, which tells its owner what went wrong and how to fix it. The same
//! problem on the same day is one entry with a count.

use std::{collections::HashMap, sync::Mutex, time::Duration};

use jiff::{Timestamp, ToSpan};
use queries::NewEntry;
use repaint_config::tiers::{Limit, Tier};
use repaint_database::Database;
use repaint_service::{
    info,
    log::{self, Outage},
    warning,
};
use sha2::{Digest, Sha256};
use tokio::{sync::Notify, time};
use twilight_model::id::{Id, marker::GenericMarker};

use crate::{
    app::App,
    lib::{
        handling::Failure,
        plans::queries::guilds_allowed_more,
        utils::{ChannelId, GuildId, lock},
    },
};

/// The most entries waiting to be saved.
const MAX_WAITING: usize = 1_000;

/// The most entries saved at once.
const BATCH: usize = 100;

/// How long entries are gathered before they're saved together.
const GATHER_FOR: Duration = Duration::from_millis(250);

/// The most old entries deleted for each plan in one cleanup.
const CLEANUP_BATCH: i64 = 1_000;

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

// What can go wrong in a server, and what its owner can do about each.

macro_rules! problems {
    ($($name:ident = $code:literal: $title:literal, $description:literal, $solution:literal;)*) => {
        /// A problem that whoever runs a server can do something about.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Problem { $($name,)* }

        impl Problem {
            /// What it's saved under. A number is Discord's own code for it.
            pub fn code(self) -> &'static str {
                match self { $(Self::$name => $code,)* }
            }

            pub fn from_code(code: &str) -> Option<Self> {
                match code { $($code => Some(Self::$name),)* _ => None }
            }

            pub fn title(self) -> &'static str {
                match self { $(Self::$name => $title,)* }
            }

            pub fn description(self) -> &'static str {
                match self { $(Self::$name => $description,)* }
            }

            pub fn solution(self) -> &'static str {
                match self { $(Self::$name => $solution,)* }
            }
        }
    };
}

problems! {
    TranscriptLimit = "transcript_limit": "Transcript could not be generated",
        "The captured messages exceeded the transcript size limit, or this worker was already generating its maximum number of transcripts. The message deletion or moderation action still completed.",
        "Use smaller batches for future purges involving very large messages, and avoid starting many exports at once. Do not repeat the moderation action just to recreate its log. A transcript cannot reconstruct messages that were never captured.";

    AutomodWorkLimit = "automod_work_limit": "Automod inspection reached its safety limit",
        "A trigger in this rule exceeded its matching work budget. Unconfirmed conditions were skipped; conclusively matched rules continued to run.",
        "Review complex regexes and overlapping word lists. Prefer Words with WholeWord for literal lists, and simplify large repetitions or split expressions into smaller rules. Unicode boundaries remain supported, but matching has a shared work budget.";

    AutomodCapacity = "automod_capacity": "Automod inspection was overloaded or expired",
        "This message could not be inspected before its deadline, or its guild reached the queue limit. This was not a clean no-match result.",
        "Review expensive rules and traffic bursts. If this affects multiple servers, the host may need more CPU capacity.";

    AutomodConfiguration = "automod_configuration": "Automod configuration could not be loaded",
        "The saved configuration was rejected by the automod engine. Inspection could not start for this configuration.",
        "Open automod settings and save the configuration again to see validation details. Reduce expanded regex repetitions and check the current program-size limits.";

    MissingPermissions = "50013": "Missing permissions",
        "Discord refused the action because Repaint does not have the required permissions or role hierarchy.",
        "Check Repaint's permissions in this server and channel. For moderation and role changes, place Repaint's highest role above the target's roles. Administrators and the server owner cannot be timed out.";

    MissingAccess = "50001": "Access denied",
        "Repaint can no longer access the requested Discord resource.",
        "Check channel access, permission overrides, and whether Repaint is still in the server.";

    UnknownWebhook = "10015": "Webhook no longer exists",
        "The configured webhook was deleted or is no longer available.",
        "Clear the feature's webhook setting and save, then select the destination channel again to create a replacement.";

    InvalidWebhookToken = "50027": "Webhook token is invalid",
        "Discord no longer accepts the configured webhook credentials.",
        "Clear the feature's webhook setting and save, then select the destination channel again to create a replacement.";

    UnknownChannel = "10003": "Channel no longer exists",
        "The channel configured for this action could not be found.",
        "Choose an existing channel in the feature's settings.";

    UnknownGuild = "10004": "Server unavailable",
        "Discord could not find the server for this action.",
        "Check that Repaint is still a member of this server and try again.";

    UnknownMember = "10007": "Member no longer in the server",
        "The target member left the server before the action could complete.",
        "Check that the member is still in the server before retrying the action.";

    UnknownMessage = "10008": "Message no longer exists",
        "The message was deleted before Repaint could update or remove it.",
        "No action is needed if the message was already removed. If this is a review message, submit a new report or request.";

    UnknownRole = "10011": "Role no longer exists",
        "A role used by this action could not be found.",
        "Remove the missing role from the feature's settings or select a replacement.";

    UnknownUser = "10013": "User unavailable",
        "Discord could not find the target user.",
        "Check the user ID and retry if the account is still available.";

    UnknownBan = "10026": "User is not banned",
        "The ban was removed before Repaint could undo it.",
        "No further action is needed if the user has already been unbanned.";

    CannotMessageUser = "50007": "Direct message could not be delivered",
        "Discord did not allow Repaint to send this user a direct message.",
        "The user may have disabled server DMs, blocked Repaint, or no longer share a server with it. The moderation action can still succeed without its notification.";

    ArchivedThread = "50083": "Thread is archived",
        "Repaint cannot send this message while the thread is archived.",
        "Unarchive the thread or select another destination channel.";

    StorageFull = "storage_full": "Storage is full",
        "One of this server's storage quotas is full, so Repaint has stopped storing new data there. When cached messages are full, deleted and edited message logs, message search, purges, quick actions, reports, and transcripts stop working for new messages.",
        "Turn on automatic cleanup for this store in General Settings, lower how long items are kept, or upgrade to Paintbrush for more storage.";

    DetectionStorageLow = "detection_storage_low": "AI Auto Moderation storage is nearly full",
        "New signals are being saved without their flagged messages to keep room, so cases show them as not checked. Flows keep working until storage is full.",
        "Keep cleanup on for AI Auto Moderation in Plan & Storage, review open cases so closed ones can be removed, or upgrade to Paintbrush for more storage.";

    DetectionAvatarCheck = "detection_avatar_check": "Some avatars aren't compared",
        "Avatars are compared with banned members', but one couldn't be, because the media service didn't answer or too many were waiting. Names are still compared.",
        "If this keeps happening outside a raid, ask whoever runs this Repaint instance to check its media service.";

    PluginKeyDead = "plugin_key_dead": "A plugin app is using a key that no longer works",
        "A key that was revoked, or expired after being rotated, is still being sent to the Plugin API. Its calls are refused.",
        "Give the app a current key from the Plugins page, or remove the old one from wherever it's set.";

    PluginWebhookFailing = "plugin_webhook_failing": "A plugin app isn't getting its notices",
        "Repaint couldn't deliver word of case changes to a plugin app's address. It tries again for about a day, then drops what it couldn't send.",
        "Check the address and that the app is running, on the Plugins page. The app can read the cases it missed through the Plugin API.";

    PluginRateLimited = "plugin_rate_limited": "A plugin app reached its request limit",
        "A plugin app sent more requests in a minute than its key or this server's plan allows, so some were refused. The app can send them again.",
        "Have the app send fewer, larger batches, raise the key's limit on the Plugins page, or upgrade to Paintbrush for more requests.";

    DetectionAccountFingerprints = "detection_account_fingerprints": "Account fingerprints are full",
        "This server reads members' profiles, but keeps as many fingerprints as its plan allows, so changes by members without one aren't noticed. New members are still read.",
        "Switch off profile surfaces you no longer need, or upgrade to Paintbrush.";

    DetectionAccountLinks = "detection_account_links": "Linked accounts couldn't be kept",
        "An alt pattern matched, but this server keeps as many linked accounts as its plan allows, or AI Auto Moderation storage is full, so the accounts weren't linked.",
        "Remove links you no longer need from case pages, remove a pattern's links, free AI Auto Moderation storage, or upgrade to Paintbrush.";

    DetectionRouteTarget = "detection_route_target": "A flow routes nowhere",
        "A flow tried to move a signal or case to a flow that's off or past your plan's flow limit, so it stayed where it was.",
        "Turn the target flow on, remove the Route step, or upgrade to Paintbrush for more flows.";

    DetectionAlertChannel = "detection_alert_channel": "AI Auto Moderation alerts are paused",
        "Repaint can't post case alerts in the alert channel right now, and media isn't scanned until it can, since only that channel may show it. Cases are still recorded, and alerts resume with a count of what was missed once the channel works again.",
        "Make sure the alert channel is age-restricted and that Repaint's webhook is still there, or choose the alert channel again in Auto Moderation > AI Auto Moderation.";

    DetectionAutomodRules = "detection_automod_rules": "Filter bypass can't read AutoMod rules",
        "Repaint couldn't read this server's Discord AutoMod rules, so messages weren't checked against their blocked terms.",
        "Give Repaint the Manage Server permission, or turn off AutoMod keyword rules under Filter bypass in Auto Moderation > AI Auto Moderation.";

    DetectionBlockedTerms = "detection_blocked_terms": "Some blocked terms aren't checked",
        "This server has more blocked terms than fit in one Filter bypass check, so some are left out.",
        "Use fewer or shorter terms in Filter bypass's dictionaries or AutoMod's keyword lists, or turn off AutoMod keyword rules under Filter bypass.";

    DetectionQueueFull = "detection_queue_full": "Case queue is full",
        "This server reached its open case limit, so a flow applied its rule for a full queue: it refused the new case, expired its oldest one, or acted on the new one without review.",
        "Review open cases, let flows act on more of them automatically, or upgrade to Paintbrush for more open cases. Signals are still recorded.";

    StorageCleanupRecent = "storage_cleanup_recent": "Cleanup removed recent messages",
        "A storage cleanup removed cached messages less than a day old to stay under this server's quota. Deleted and edited message logs, message search, purges, quick actions, reports, and transcripts can't use those messages anymore.",
        "Raise the cleanup rule\'s target, turn off \"Delete newer items if needed\", or upgrade to Paintbrush for more message storage.";

    InvalidConfiguration = "invalid_configuration": "Saved configuration is invalid",
        "The saved server settings did not pass validation. Repaint is using the default settings until they are corrected.",
        "Review and save this server's settings again. If the dashboard cannot load the configuration, ask the bot operator to check the stored guild configuration against the current schema.";

    InvalidResponse = "invalid_response": "Response could not be rendered",
        "The configured response did not produce a valid Discord message.",
        "Check this response's template, conditional blocks, and Discord message limits. An intentionally empty or disabled response does not create this error.";

    ResponseShortened = "response_shortened": "Response was shortened to send",
        "A value in this response was longer than Discord allows, so Repaint cut it short and added how many characters were left out.",
        "Add a length to that variable in the response, such as ${message_content|truncate:512}, to choose where it's cut.";

    ReviewResponseFormat = "review_response_format": "A response couldn't replace a card",
        "The message was sent as a Components V2 card, and this server's response for its next state is a classic message. Discord can't turn a card back into one, so Repaint sent the default instead.",
        "Make that response a Components V2 message in the response editor, or reset it to the default.";

    AuditLogUnreadable = "audit_log_unreadable": "Repaint can't read the audit log",
        "Repaint couldn't tell who deleted a reported message, because it doesn't have the View Audit Log permission. The report says an unknown source deleted it, and deletion rules for moderators and bots can't apply.",
        "Give Repaint the View Audit Log permission.";

    InvalidWebhook = "invalid_webhook": "Webhook is not configured correctly",
        "The saved webhook URL could not be read.",
        "Clear the feature's webhook setting and save, then select the destination channel again to create a replacement.";

    RoleConfiguration = "role_configuration": "Role action cannot be applied",
        "A configured role or target is outside Repaint's allowed role hierarchy, is managed by Discord, or is no longer available.",
        "Check Manage Roles, move Repaint's highest role above the target and configured roles, and remove managed or missing roles from the action.";

    ChannelConfiguration = "channel_configuration": "Channel belongs to another server",
        "The configured message destination does not belong to this server.",
        "Choose a channel from this server in the action's settings.";

    DiscordUnavailable = "discord_unavailable": "Discord is temporarily unavailable",
        "Discord could not complete the request because of a temporary service or connection failure.",
        "Try the action again later. If it keeps happening, check Discord's service status.";

    RateLimited = "rate_limited": "Discord rate limit reached",
        "Discord could not complete the request after rate-limit handling.",
        "Wait before retrying. Reduce repeated actions if this continues.";
}

/// Deletes some of the entries older than each server's plan keeps.
pub async fn clean_up(app: &App) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    let limit = Limit::ErrorLogRetentionDays;
    for tier in Tier::ALL {
        let before = Timestamp::now() - (limit.on(tier) * 24).hours();
        let others = guilds_allowed_more(&mut connection, limit, tier).await?;
        queries::delete_before(&mut connection, before, &others, CLEANUP_BATCH).await?;
    }
    Ok(())
}

mod queries {
    use diesel::{
        ExpressionMethods, Insertable, QueryResult,
        dsl::sql,
        sql_query,
        sql_types::{Array, BigInt, Text, Timestamptz},
        upsert::excluded,
    };
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::{Database, Error, tables::bot_error};

    #[derive(Clone, Debug, Insertable)]
    #[diesel(table_name = bot_error)]
    pub struct NewEntry {
        pub id: String,
        pub guild_id: String,
        pub title: &'static str,
        pub description: &'static str,
        pub solution: &'static str,
        pub operation: String,
        pub code: &'static str,
        pub channel_id: Option<String>,
        pub target_id: Option<String>,
        pub response_key: Option<String>,
        pub rule_id: Option<String>,
        pub occurrences: i32,
        pub first_seen_at: Timestamp,
        pub last_seen_at: Timestamp,
    }

    /// Deletes some entries last seen before a time, except in some servers.
    pub async fn delete_before(
        connection: &mut AsyncPgConnection,
        before: Timestamp,
        except: &[String],
        limit: i64,
    ) -> QueryResult<usize> {
        // Diesel can't delete from a table by what it finds in the same one.
        sql_query(
            r#"DELETE FROM "BotError" WHERE id IN (
                SELECT id FROM "BotError"
                WHERE last_seen_at <= $1 AND guild_id <> ALL($2) LIMIT $3
            )"#,
        )
        .bind::<Timestamptz, _>(before)
        .bind::<Array<Text>, _>(except)
        .bind::<BigInt, _>(limit)
        .execute(connection)
        .await
    }

    /// Saves entries, counting toward the ones that are there already.
    pub async fn save(database: &Database, entries: &[NewEntry]) -> Result<(), Error> {
        let mut connection = database.get().await?;

        diesel::insert_into(bot_error::table)
            .values(entries)
            .on_conflict(bot_error::id)
            .do_update()
            .set((
                bot_error::occurrences
                    .eq(bot_error::occurrences + excluded(bot_error::occurrences)),
                bot_error::first_seen_at.eq(sql::<Timestamptz>(
                    r#"least("BotError".first_seen_at, excluded.first_seen_at)"#,
                )),
                bot_error::last_seen_at.eq(sql::<Timestamptz>(
                    r#"greatest("BotError".last_seen_at, excluded.last_seen_at)"#,
                )),
            ))
            .execute(&mut connection)
            .await?;
        Ok(())
    }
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
