//! What was done in each server and who did it, which its staff can read in the dashboard.

use std::{
    collections::{BTreeMap, HashMap, hash_map},
    mem,
    sync::{Arc, Mutex, MutexGuard},
};

use diesel::{ExpressionMethods, Insertable, upsert::excluded};
use diesel_async::RunQueryDsl;
use jiff::{Timestamp, ToSpan};
use queries::NewEntry;
use repaint_config::tiers::{Limit, Tier};
use repaint_database::{
    Database,
    tables::{AuditActorType, AuditKind, InfractionAction, ModerationSource, moderation_day},
};
use repaint_service::error;
use tokio::sync::Notify;

use crate::{
    app::App,
    lib::{
        handling::Failure,
        infractions::Infraction,
        plans::queries::guilds_allowed_more,
        settings::Settings,
        utils::{ChannelId, GuildId, UserId, lock},
    },
};

/// The most entries saved at once.
const BATCH: usize = 100;

/// The most entries waiting to be saved. More are left out.
const MAX_WAITING: usize = 10_000;

/// How many old entries are deleted at once, and how often that's done for each plan in one
/// cleanup.
const CLEANUP_BATCH: i64 = 1_000;
const MAX_CLEANUP_BATCHES: usize = 100;

const MAX_REASON_LENGTH: usize = 1_024;
const MAX_NAME_LENGTH: usize = 100;

macro_rules! actions {
    ($($name:ident = $key:literal: $kind:ident, $label:literal;)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Action { $($name,)* }

        impl Action {
            /// What it's saved as.
            pub fn key(self) -> &'static str {
                match self { $(Self::$name => $key,)* }
            }

            pub fn from_key(key: &str) -> Option<Self> {
                match key { $($key => Some(Self::$name),)* _ => None }
            }

            /// What the dashboard calls it.
            pub fn label(self) -> &'static str {
                match self { $(Self::$name => $label,)* }
            }

            pub fn kind(self) -> AuditKind {
                match self { $(Self::$name => AuditKind::$kind,)* }
            }
        }
    };
}

actions! {
    Warn = "warn": Punishment, "Warned";
    Mute = "mute": Punishment, "Muted";
    Kick = "kick": Punishment, "Kicked";
    Ban = "ban": Punishment, "Banned";
    Unmute = "unmute": Punishment, "Unmuted";
    Unban = "unban": Punishment, "Unbanned";
    InfractionDeleted = "infraction_deleted": Punishment, "Deleted a punishment's record";
    InfractionsCleared = "infractions_cleared": Punishment, "Cleared punishment records";
    PunishmentUndone = "punishment_undone": Punishment, "Undid a punishment";
    MessageDeleted = "message_deleted": Deletion, "Deleted messages";
    MessagesPurged = "messages_purged": Deletion, "Purged messages";
    CaseConfirmed = "case_confirmed": Review, "Confirmed a case";
    CaseDismissed = "case_dismissed": Review, "Marked a case a false positive";
    CaseMoved = "case_moved": Review, "Moved a case to another flow";
    CaseFlagged = "case_flagged": Review, "Flagged to a flow";
    LinkRemoved = "link_removed": Review, "Removed a link between accounts";
    ReportResolved = "report_resolved": Review, "Resolved a member report";
    ReportDisregarded = "report_disregarded": Review, "Disregarded a member report";
    BanRequestAccepted = "ban_request_accepted": Review, "Accepted a ban request";
    BanRequestDenied = "ban_request_denied": Review, "Denied a ban request";
    BanRequestDisregarded = "ban_request_disregarded": Review, "Disregarded a ban request";
    BanRequestClosed = "ban_request_closed": Review, "Closed a ban request";
    ChannelLocked = "channel_locked": Lock, "Locked a channel";
    ChannelUnlocked = "channel_unlocked": Lock, "Unlocked a channel";
    LockdownStarted = "lockdown_started": Lock, "Started a lockdown";
    LockdownEnded = "lockdown_ended": Lock, "Ended a lockdown";
    PluginAppConnected = "plugin_app_connected": Change, "Connected a plugin app";
    PluginAppDisconnected = "plugin_app_disconnected": Change, "Disconnected a plugin app";
    PluginKindOn = "plugin_kind_on": Change, "Turned on a plugin signal";
    PluginKindOff = "plugin_kind_off": Change, "Turned off a plugin signal";
    PluginKeyMade = "plugin_key_made": Change, "Made a plugin key";
    PluginKeyRotated = "plugin_key_rotated": Change, "Rotated a plugin key";
    PluginKeyRevoked = "plugin_key_revoked": Change, "Revoked a plugin key";
    PluginWebhookSet = "plugin_webhook_set": Change, "Set a plugin webhook";
    PluginWebhookRemoved = "plugin_webhook_removed": Change, "Removed a plugin webhook";
}

/// Who did something.
#[derive(Clone, Debug)]
pub struct Actor {
    pub kind: AuditActorType,
    /// The member's ID, or the flow's or rule's.
    pub id: Option<String>,
    pub name: Option<String>,
    /// Whether the reason names something its readers may not see.
    pub is_reason_hidden: bool,
    /// Where the daily totals count it, when that isn't clear from who did it.
    pub source: Option<ModerationSource>,
}

impl Actor {
    pub fn of(kind: AuditActorType) -> Self {
        Self {
            kind,
            id: None,
            name: None,
            is_reason_hidden: false,
            source: None,
        }
    }

    pub fn repaint() -> Self {
        Self::of(AuditActorType::Repaint)
    }

    pub fn moderator(id: UserId) -> Self {
        Self {
            id: Some(id.to_string()),
            ..Self::of(AuditActorType::Moderator)
        }
    }
}

/// What an entry is about, besides its member.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reference {
    Infraction(i32),
    Case(i32),
    Report(i32),
    BanRequest(i32),
}

impl Reference {
    fn parts(self) -> (&'static str, i32) {
        match self {
            Self::Infraction(id) => ("infraction", id),
            Self::Case(id) => ("case", id),
            Self::Report(id) => ("report", id),
            Self::BanRequest(id) => ("ban_request", id),
        }
    }
}

/// Something that was done.
#[derive(Clone, Debug)]
pub struct Event {
    pub guild_id: GuildId,
    pub action: Action,
    pub actor: Actor,
    pub target_id: Option<UserId>,
    pub channel_id: Option<ChannelId>,
    pub reference: Option<Reference>,
    pub reason: Option<String>,
    /// How many things it was done to.
    pub count: Option<i32>,
    pub until: Option<Timestamp>,
    pub note: Option<String>,
}

impl Event {
    pub fn new(guild_id: GuildId, action: Action, actor: Actor) -> Self {
        Self {
            guild_id,
            action,
            actor,
            target_id: None,
            channel_id: None,
            reference: None,
            reason: None,
            count: None,
            until: None,
            note: None,
        }
    }

    /// Describes a punishment, or one that was lifted.
    pub fn punished(infraction: &Infraction, actor: Actor) -> Self {
        let action = match infraction.action {
            InfractionAction::Warn => Action::Warn,
            InfractionAction::Mute => Action::Mute,
            InfractionAction::Kick => Action::Kick,
            InfractionAction::Ban => Action::Ban,
            InfractionAction::Unmute => Action::Unmute,
            InfractionAction::Unban => Action::Unban,
        };

        let is_reason_hidden = actor.is_reason_hidden;
        Self {
            target_id: Some(infraction.target_id),
            reference: Some(Reference::Infraction(infraction.id)),
            reason: infraction.reason.clone().filter(|_| !is_reason_hidden),
            until: infraction.expires_at,
            ..Self::new(infraction.guild_id, action, actor)
        }
    }

    /// Describes an infraction that was deleted.
    ///
    /// # Arguments
    ///
    /// * `was_lifted` - Whether its punishment ended with it.
    pub fn deleted(
        infraction: &Infraction,
        actor: Actor,
        was_lifted: bool,
        reason: Option<&str>,
    ) -> Self {
        let name = match infraction.action {
            InfractionAction::Warn => "A warning",
            InfractionAction::Mute => "A mute",
            InfractionAction::Kick => "A kick",
            InfractionAction::Ban => "A ban",
            InfractionAction::Unmute => "An unmute",
            InfractionAction::Unban => "An unban",
        };

        let goes_on = matches!(
            infraction.action,
            InfractionAction::Mute | InfractionAction::Ban
        );
        Self {
            action: Action::InfractionDeleted,
            reason: reason.map(str::to_owned),
            until: None,
            note: Some(if was_lifted && goes_on {
                format!("{name}, which was lifted")
            } else {
                name.to_owned()
            }),
            ..Self::punished(infraction, actor)
        }
    }
}

#[derive(Default)]
struct Waiting {
    events: Vec<(Event, Timestamp)>,
    dropped: usize,
}

/// Every server's audit log. Entries are saved a moment after they're recorded.
pub struct AuditLog {
    database: Database,
    settings: Arc<Settings>,
    waiting: Mutex<Waiting>,
    arrived: Notify,
    /// Held while entries are saved, so flushing also waits for a save that's under way.
    saving: tokio::sync::Mutex<()>,
}

impl AuditLog {
    pub fn new(database: Database, settings: Arc<Settings>) -> Self {
        Self {
            database,
            settings,
            waiting: Mutex::default(),
            arrived: Notify::new(),
            saving: tokio::sync::Mutex::default(),
        }
    }

    pub fn record(&self, event: Event) {
        let mut waiting = self.waiting();
        if waiting.events.len() >= MAX_WAITING {
            waiting.dropped += 1;
            return;
        }
        waiting.events.push((event, Timestamp::now()));
        self.arrived.notify_one();
    }

    /// Saves entries as they arrive, for as long as the program runs.
    pub async fn run(&self) {
        loop {
            self.arrived.notified().await;
            self.flush().await;
        }
    }

    /// Saves every entry that's waiting.
    pub async fn flush(&self) {
        let _saving = self.saving.lock().await;
        loop {
            let Waiting { events, dropped } = mem::take(&mut *self.waiting());
            if dropped > 0 {
                error!("The audit log had no room for {dropped} entries, so they're lost.");
            }

            if events.is_empty() {
                return;
            }

            for batch in events.chunks(BATCH) {
                let entries = batch.iter().map(|(event, at)| NewEntry::new(event, *at));
                if let Err(failure) = queries::save(&self.database, entries.collect()).await {
                    let count = batch.len();
                    error!("Couldn't save {count} entries of the audit log: {failure}.");
                }

                if let Err(failure) = count(&self.database, &self.settings, batch).await {
                    let count = batch.len();
                    error!("Couldn't count {count} actions in the daily totals: {failure}.");
                }
            }
        }
    }

    fn waiting(&self) -> MutexGuard<'_, Waiting> {
        lock(&self.waiting)
    }
}

/// Deletes entries older than each server's plan keeps.
pub async fn clean_up(app: &App) -> Result<(), Failure> {
    let mut connection = app.database.get().await?;
    let limit = Limit::AuditLogRetentionDays;
    for tier in Tier::ALL {
        let before = Timestamp::now() - (limit.on(tier) * 24).hours();
        let others = guilds_allowed_more(&mut connection, limit, tier).await?;
        for _ in 0..MAX_CLEANUP_BATCHES {
            let deleted =
                queries::delete_before(&mut connection, before, &others, CLEANUP_BATCH).await?;
            if deleted < CLEANUP_BATCH as usize {
                break;
            }
        }
    }

    Ok(())
}

/// Cuts text to a length, counted like JavaScript. Empty text is none.
fn clip(text: Option<&str>, length: usize) -> Option<String> {
    let text = text.filter(|text| !text.is_empty())?;
    if repaint_text::length(text) <= length {
        return Some(text.to_owned());
    }
    let units: Vec<u16> = text.encode_utf16().take(length - 1).collect();
    Some(String::from_utf16_lossy(&units) + "…")
}

// How much was moderated each day, which the dashboard's statistics show.

#[derive(Clone, Debug, Insertable)]
#[diesel(table_name = moderation_day)]
struct NewDay {
    guild_id: String,
    day: String,
    /// Empty for what Repaint did by itself.
    moderator_id: String,
    action: &'static str,
    source: ModerationSource,
    count: i32,
}

/// Adds what was done to its server's totals, in servers that keep them.
pub async fn count(
    database: &Database,
    settings: &Settings,
    events: &[(Event, Timestamp)],
) -> Result<(), Failure> {
    let mut is_kept = HashMap::new();

    // In one order everywhere, so two counts at once can't wait for each other.
    let mut totals: BTreeMap<String, NewDay> = BTreeMap::new();

    for (event, at) in events {
        let Some(action) = counted_as(event.action) else {
            continue;
        };

        let is_kept = match is_kept.entry(event.guild_id) {
            hash_map::Entry::Occupied(known) => *known.get(),
            hash_map::Entry::Vacant(new) => {
                let settings = settings.guild(event.guild_id).await?;
                *new.insert(settings.data.detection.statistics_days > 0)
            }
        };
        if !is_kept {
            continue;
        }

        let source = source_of(&event.actor);
        let day = NewDay {
            guild_id: event.guild_id.to_string(),
            day: at.strftime("%Y-%m-%d").to_string(),
            moderator_id: match source {
                ModerationSource::Automatic => String::new(),
                _ => event.actor.id.clone().unwrap_or_default(),
            },
            action,
            source,
            count: 0,
        };

        let key = [
            &day.guild_id,
            &day.day,
            &day.moderator_id,
            action,
            source.name(),
        ]
        .join(":");

        // Clearing a member's infractions is one event for all of them.
        let count = match event.action {
            Action::InfractionsCleared => event.count.unwrap_or(1),
            _ => 1,
        };
        totals.entry(key).or_insert(day).count += count;
    }

    if totals.is_empty() {
        return Ok(());
    }

    let mut connection = database.get().await?;
    diesel::insert_into(moderation_day::table)
        .values(totals.into_values().collect::<Vec<_>>())
        .on_conflict((
            moderation_day::guild_id,
            moderation_day::day,
            moderation_day::moderator_id,
            moderation_day::action,
            moderation_day::source,
        ))
        .do_update()
        .set(moderation_day::count.eq(moderation_day::count + excluded(moderation_day::count)))
        .execute(&mut connection)
        .await?;

    Ok(())
}

/// Gets which total an action counts toward, if any.
fn counted_as(action: Action) -> Option<&'static str> {
    use Action::*;
    match action {
        Warn
        | Mute
        | Kick
        | Ban
        | Unmute
        | Unban
        | InfractionDeleted
        | ReportResolved
        | ReportDisregarded
        | BanRequestAccepted
        | BanRequestDenied
        | BanRequestDisregarded => Some(action.key()),
        InfractionsCleared | PunishmentUndone => Some(InfractionDeleted.key()),
        _ => None,
    }
}

fn source_of(actor: &Actor) -> ModerationSource {
    actor.source.unwrap_or(match actor.kind {
        AuditActorType::Moderator => ModerationSource::Moderator,
        _ => ModerationSource::Automatic,
    })
}

mod queries {
    use std::collections::BTreeMap;

    use diesel::{
        Insertable, QueryResult, sql_query,
        sql_types::{Array, BigInt, Text, Timestamptz},
    };
    use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_database::{
        CountedTable, Database, Error, next_ids,
        tables::{AuditActorType, AuditKind, audit_entry},
    };

    use super::{Event, MAX_NAME_LENGTH, MAX_REASON_LENGTH, Reference, clip};

    #[derive(Clone, Debug, Insertable)]
    #[diesel(table_name = audit_entry)]
    pub struct NewEntry {
        id: i32,
        guild_id: String,
        at: Timestamp,
        kind: AuditKind,
        action: &'static str,
        actor_type: AuditActorType,
        actor_id: Option<String>,
        actor_name: Option<String>,
        target_id: Option<String>,
        channel_id: Option<String>,
        reference_type: Option<&'static str>,
        reference_id: Option<i32>,
        reason: Option<String>,
        count: Option<i32>,
        until: Option<Timestamp>,
        note: Option<String>,
    }

    impl NewEntry {
        pub fn new(event: &Event, at: Timestamp) -> Self {
            let reference = event.reference.map(Reference::parts);
            Self {
                // It gets one when it's saved.
                id: 0,
                guild_id: event.guild_id.to_string(),
                at,
                kind: event.action.kind(),
                action: event.action.key(),
                actor_type: event.actor.kind,
                actor_id: event.actor.id.clone(),
                actor_name: clip(event.actor.name.as_deref(), MAX_NAME_LENGTH),
                target_id: event.target_id.map(|id| id.to_string()),
                channel_id: event.channel_id.map(|id| id.to_string()),
                reference_type: reference.map(|(kind, _)| kind),
                reference_id: reference.map(|(_, id)| id),
                reason: clip(event.reason.as_deref(), MAX_REASON_LENGTH),
                count: event.count,
                until: event.until,
                note: clip(event.note.as_deref(), MAX_NAME_LENGTH),
            }
        }
    }

    /// Deletes some entries from before a time, except in some servers.
    pub async fn delete_before(
        connection: &mut AsyncPgConnection,
        before: Timestamp,
        except: &[String],
        limit: i64,
    ) -> QueryResult<usize> {
        // Diesel has no condition on two columns at once.
        sql_query(
            r#"DELETE FROM "AuditEntry" WHERE (guild_id, id) IN (
                SELECT guild_id, id FROM "AuditEntry"
                WHERE at <= $1 AND guild_id <> ALL($2) LIMIT $3
            )"#,
        )
        .bind::<Timestamptz, _>(before)
        .bind::<Array<Text>, _>(except)
        .bind::<BigInt, _>(limit)
        .execute(connection)
        .await
    }

    /// Saves entries, numbering each server's.
    pub async fn save(database: &Database, mut entries: Vec<NewEntry>) -> Result<(), Error> {
        let mut counts = BTreeMap::new();
        for entry in &entries {
            *counts.entry(entry.guild_id.clone()).or_insert(0) += 1;
        }

        let mut connection = database.get().await?;
        connection
            .transaction(async |connection| {
                // In one order everywhere, so two saves at once can't wait for each other.
                for (guild_id, count) in &counts {
                    let ids =
                        next_ids(connection, guild_id, CountedTable::AuditEntry, *count).await?;
                    let own = entries
                        .iter_mut()
                        .filter(|entry| entry.guild_id == *guild_id);
                    for (entry, id) in own.zip(ids) {
                        entry.id = id;
                    }
                }

                diesel::insert_into(audit_entry::table)
                    .values(&entries)
                    .execute(connection)
                    .await
            })
            .await?;

        Ok(())
    }
}
