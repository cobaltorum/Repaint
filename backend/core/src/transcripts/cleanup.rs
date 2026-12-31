//! Deletes transcripts and their media once they expire, or when a server's rules want room.

use std::sync::{Arc, PoisonError};

use diesel_async::AsyncConnection;
use jiff::{Timestamp, ToSpan};
use repaint_config::tiers::{StorageKind, Tier};
use repaint_database::tables::UsageKind;

use super::queries::{self, Which};
use crate::{
    app::App,
    handling::{Failure, Place},
    ids::GuildId,
    settings::GuildSettings,
    storage::{self, CleanupPlan},
};

/// How many are deleted at once, when they expired and when a rule makes room.
const BATCH: i64 = 1_000;
const RULE_BATCH: i64 = 100;

const KINDS: [StorageKind; 2] = [StorageKind::Transcripts, StorageKind::Media];

fn counted(kind: StorageKind) -> UsageKind {
    match kind {
        StorageKind::Media => UsageKind::Media,
        _ => UsageKind::Transcripts,
    }
}

/// Deletes what expired and what nothing uses, then runs the rules that are due.
pub async fn clean_up(app: &Arc<App>) -> Result<(), Failure> {
    let now = Timestamp::now();
    while app.delete_transcripts(Which::Expired(now), BATCH).await? == BATCH as usize {}
    loop {
        let mut connection = app.database.get().await?;
        // Newer ones may be about to be used.
        let unused = queries::unused_media(&mut connection, now - 1.hour(), BATCH).await?;
        drop(connection);
        let count = unused.len();
        app.delete_media(unused).await?;
        if count < BATCH as usize {
            break;
        }
    }

    for kind in KINDS {
        // A rule starts at half full at the earliest, so less than that needs no look.
        let quotas = Tier::ALL.map(|tier| kind.quota().on(tier));
        let least = quotas.into_iter().min().unwrap_or_default() / 2;
        let mut connection = app.database.get().await?;
        let guilds = storage::queries::guilds_above(&mut connection, counted(kind), least).await?;
        drop(connection);
        for guild_id in guilds.iter().filter_map(|id| id.parse().ok()) {
            if app.cache.guild(guild_id).is_none() {
                continue;
            }
            if let Err(failure) = app.run_due_rule(guild_id, kind).await {
                let place = Place {
                    guild_id: Some(guild_id),
                    ..Place::default()
                };
                app.report(
                    &failure,
                    "Could not run a transcript storage cleanup.",
                    place,
                );
            }
        }
        app.forget_full(kind).await?;
    }
    Ok(())
}

impl App {
    /// Gets how much a server stores, and starts its cleanup rule if that's due.
    pub(super) async fn read_usage(
        self: &Arc<Self>,
        settings: &Arc<GuildSettings>,
        kind: StorageKind,
    ) -> Result<i64, Failure> {
        let used = self.usage(settings.id, kind).await?;
        if let Some(plan) = self.start_cleanup(settings, kind, used) {
            let (app, guild_id) = (Arc::clone(self), settings.id);
            self.tasks.spawn(async move {
                if let Err(failure) = app.run_rule(guild_id, kind, plan, used).await {
                    let place = Place {
                        guild_id: Some(guild_id),
                        ..Place::default()
                    };
                    app.report(&failure, "Could not run a storage cleanup rule.", place);
                }
            });
        }
        Ok(used)
    }

    async fn usage(&self, guild_id: GuildId, kind: StorageKind) -> Result<i64, Failure> {
        let mut connection = self.database.get().await?;
        Ok(storage::queries::usage(&mut connection, guild_id, counted(kind)).await?)
    }

    fn start_cleanup(
        &self,
        settings: &GuildSettings,
        kind: StorageKind,
        used: i64,
    ) -> Option<CleanupPlan> {
        let plan = self.cleanup_rules.plan(settings, kind, used)?;
        let cleaning = self.transcripts.cleaning.lock();
        let is_first = cleaning
            .unwrap_or_else(PoisonError::into_inner)
            .insert((settings.id, kind));
        is_first.then_some(plan)
    }

    async fn run_due_rule(&self, guild_id: GuildId, kind: StorageKind) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let used = self.usage(guild_id, kind).await?;
        if let Some(plan) = self.start_cleanup(&settings, kind, used) {
            self.run_rule(guild_id, kind, plan, used).await?;
        }
        Ok(())
    }

    /// Deletes the oldest first, until enough is free.
    async fn run_rule(
        &self,
        guild_id: GuildId,
        kind: StorageKind,
        plan: CleanupPlan,
        used: i64,
    ) -> Result<(), Failure> {
        let done = async {
            let mut left = used;
            let mut cutoffs = vec![plan.created_before];
            if plan.created_before.is_some() && plan.takes_newer {
                cutoffs.push(None);
            }
            for cutoff in cutoffs {
                while left > plan.target {
                    let count = if kind == StorageKind::Media {
                        let mut connection = self.database.get().await?;
                        let oldest =
                            queries::oldest_media(&mut connection, guild_id, cutoff, RULE_BATCH);
                        let oldest = oldest.await?;
                        drop(connection);
                        self.delete_media(oldest).await?
                    } else {
                        let oldest = Which::Oldest(guild_id, cutoff);
                        self.delete_transcripts(oldest, RULE_BATCH).await?
                    };
                    if count == 0 {
                        break;
                    }
                    left = self.usage(guild_id, kind).await?;
                }
            }
            Ok(left)
        };
        let done: Result<i64, Failure> = done.await;
        let cleaning = self.transcripts.cleaning.lock();
        cleaning
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&(guild_id, kind));
        self.cleanup_rules
            .finish(guild_id, kind, done?, plan.target);
        Ok(())
    }

    async fn delete_transcripts(&self, which: Which, limit: i64) -> Result<usize, Failure> {
        let mut connection = self.database.get().await?;
        let deleted = connection.transaction(async |connection| {
            let deleted = queries::delete(connection, which, limit).await?;
            for (guild_id, size) in &deleted {
                let (kind, size) = (UsageKind::Transcripts, -i64::from(*size));
                storage::queries::add_usage(connection, guild_id, kind, size).await?;
            }
            Ok(deleted.len())
        });
        deleted
            .await
            .map_err(|error: diesel::result::Error| Failure::from(error))
    }

    /// Deletes files, first from R2, so none is left there that nothing knows of.
    async fn delete_media(&self, media: Vec<(String, String)>) -> Result<usize, Failure> {
        if media.is_empty() {
            return Ok(0);
        }
        let (ids, keys): (Vec<_>, Vec<_>) = media.into_iter().unzip();
        if let Some(r2) = &self.transcripts.r2 {
            r2.delete(&keys).await.map_err(Failure::Other)?;
        }
        let mut connection = self.database.get().await?;
        let deleted = connection.transaction(async |connection| {
            let deleted = queries::delete_media(connection, &ids).await?;
            for (guild_id, size) in &deleted {
                let kind = UsageKind::Media;
                storage::queries::add_usage(connection, guild_id, kind, -size).await?;
            }
            Ok(deleted.len())
        });
        deleted
            .await
            .map_err(|error: diesel::result::Error| Failure::from(error))
    }

    /// Forgets which servers were full once they have room, so they're told the next time.
    async fn forget_full(&self, kind: StorageKind) -> Result<(), Failure> {
        let full = || {
            let full = self.transcripts.full.lock();
            full.unwrap_or_else(PoisonError::into_inner)
        };
        let known: Vec<_> = full().iter().copied().collect();
        for (guild_id, _) in known.into_iter().filter(|(_, known)| *known == kind) {
            let used = self.usage(guild_id, kind).await?;
            let settings = self.settings.guild(guild_id).await;
            if !settings.is_ok_and(|settings| settings.is_storage_full(kind, used)) {
                full().remove(&(guild_id, kind));
            }
        }
        Ok(())
    }
}
