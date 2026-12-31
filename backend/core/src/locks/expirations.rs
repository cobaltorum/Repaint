//! Unlocks channels and ends lockdowns on time.

use std::sync::{Arc, PoisonError};

use jiff::{Timestamp, ToSpan};

use super::{LockRequest, Lockdown, Outcome, queries, queries::Due};
use crate::{
    app::App,
    audit_log::{Action, Actor, Event},
    error_log::{Problem, Report},
    handling::{Failure, Place},
};

/// The most locks that are ended at once. The rest follow the next time.
const BATCH: i64 = 100;

const RETRY_MINUTES: i64 = 10;

/// How long a channel that can't be unlocked is tried again.
const GIVE_UP_HOURS: i64 = 24;

/// A channel that couldn't be unlocked on time.
#[derive(Clone, Copy)]
pub struct Failing {
    since: Timestamp,
    retry_at: Timestamp,
}

fn guilds(app: &App) -> Vec<String> {
    let ids = app.cache.guild_ids();
    ids.iter().map(ToString::to_string).collect()
}

/// Unlocks every channel whose lock ran out.
pub async fn end_locks(app: &Arc<App>) -> Result<(), Failure> {
    let guilds = guilds(app);
    if guilds.is_empty() {
        return Ok(());
    }
    let mut connection = app.database.get().await?;
    let due = queries::due(&mut connection, &guilds, BATCH).await?;
    drop(connection);
    for due in due {
        let mut connection = app.database.get().await?;
        if !queries::claim(&mut connection, due.channel_id).await? {
            continue;
        }
        drop(connection);
        if let Err(failure) = app.end_lock(due).await {
            let operation = "Could not unlock a channel whose lock expired.";
            app.report(&failure, operation, place(due));
        }
    }
    Ok(())
}

fn place(due: Due) -> Place<'static> {
    Place {
        channel_id: Some(due.channel_id),
        ..Place::server(due.guild_id)
    }
}

/// Ends every lockdown whose time is up.
pub async fn end_lockdowns(app: &Arc<App>) -> Result<(), Failure> {
    let guilds = guilds(app);
    if guilds.is_empty() {
        return Ok(());
    }
    let mut connection = app.database.get().await?;
    let due = queries::due_lockdowns(&mut connection, &guilds).await?;
    drop(connection);
    for due in due {
        if app.locks.lockdowns.is_on(due.guild_id) {
            continue;
        }
        let mut connection = app.database.get().await?;
        if !queries::claim_lockdown(&mut connection, due.guild_id).await? {
            continue;
        }
        drop(connection);
        if let Err(failure) = app.end_lockdown(due).await {
            let operation = "Could not end a lockdown that expired.";
            app.report(&failure, operation, Place::server(due.guild_id));
            // shortcut: tried again every 10 minutes without an end, give up after a day if that
            // gets noisy.
            let mut connection = app.database.get().await?;
            let at = Timestamp::now() + RETRY_MINUTES.minutes();
            queries::retry_lockdown_end(&mut connection, due, at).await?;
        }
    }
    Ok(())
}

impl App {
    async fn end_lockdown(self: &Arc<Self>, due: Due) -> Result<(), Failure> {
        let settings = self.settings.guild(due.guild_id).await?;
        let request = LockRequest {
            executor: self.myself(due.guild_id).await?,
            reason: Some("The lockdown expired.".to_owned()),
            expires_at: None,
        };
        let lockdown = Lockdown {
            is_start: false,
            channel_id: due.channel_id,
            is_silent: false,
            has_announcement: true,
        };
        self.run_lockdown(&settings, lockdown, request, None)
            .await
            .map(drop)
    }

    async fn end_lock(&self, due: Due) -> Result<(), Failure> {
        let Due {
            guild_id,
            channel_id,
        } = due;
        let channel = match self.discord.channel(guild_id, channel_id).await {
            Ok(channel) => channel,
            Err(error) => {
                if error.status() != Some(403) {
                    let operation = "Could not fetch a channel whose lock expired.";
                    self.report(&error.into(), operation, place(due));
                }
                return self.retry_lock(due, Problem::MissingAccess).await;
            }
        };
        // Only a channel that Discord says is gone takes its lock with it.
        let channel = channel.filter(|channel| super::LOCKABLE.contains(&channel.kind));
        let Some(channel) = channel else {
            self.failing().remove(&channel_id);
            return self.forget_locks(channel_id).await;
        };

        let settings = self.settings.guild(guild_id).await?;
        let request = LockRequest {
            executor: self.myself(guild_id).await?,
            reason: Some("The lock expired.".to_owned()),
            expires_at: None,
        };
        let problem = match self.unlock_channel(&settings, &channel, &request).await? {
            Outcome::MissingPermission("View Channel") => Problem::MissingAccess,
            Outcome::Changed => {
                self.failing().remove(&channel_id);
                self.audit.record(Event {
                    channel_id: Some(channel_id),
                    note: Some("Its lock ran out".to_owned()),
                    ..Event::new(guild_id, Action::ChannelUnlocked, Actor::repaint())
                });
                let variables = self.lock_variables(&settings, channel_id, &request);
                let message = settings.render("unlock.notification", variables)?;
                self.notify_locked(guild_id, &channel, message).await;
                return Ok(());
            }
            Outcome::Unchanged => {
                self.failing().remove(&channel_id);
                return Ok(());
            }
            _ => Problem::MissingPermissions,
        };
        self.retry_lock(due, problem).await
    }

    /// Tells a server that a channel can't be unlocked, and tries again later.
    async fn retry_lock(&self, due: Due, problem: Problem) -> Result<(), Failure> {
        let now = Timestamp::now();
        let retry_at = now + RETRY_MINUTES.minutes();
        let is_over = {
            let mut failing = self.failing();
            // A retry that never came was called off by a moderator, so this is another lock.
            failing.retain(|_, known| now <= known.retry_at + RETRY_MINUTES.minutes());
            let since = failing
                .get(&due.channel_id)
                .map_or(now, |known| known.since);
            let is_over = now >= since + GIVE_UP_HOURS.hours();
            if is_over {
                failing.remove(&due.channel_id);
            } else {
                failing.insert(due.channel_id, Failing { since, retry_at });
            }
            is_over
        };
        let operation = if is_over {
            "Unlock a channel whose timed lock ended. Repaint stopped trying after a day; unlock \
             it by hand."
        } else {
            "Unlock a channel whose timed lock ended. Repaint tries again every 10 minutes for a \
             day."
        };
        self.errors.record(Report {
            channel_id: Some(due.channel_id),
            ..Report::new(due.guild_id, problem, operation)
        });
        if !is_over {
            let mut connection = self.database.get().await?;
            queries::retry_end(&mut connection, due, retry_at).await?;
        }
        Ok(())
    }

    fn failing(
        &self,
    ) -> std::sync::MutexGuard<'_, std::collections::HashMap<crate::ids::ChannelId, Failing>> {
        let failing = self.locks.failing.lock();
        failing.unwrap_or_else(PoisonError::into_inner)
    }
}
