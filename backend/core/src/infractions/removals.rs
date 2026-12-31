//! Ends mutes and temporary bans on time.

use std::sync::Arc;

use diesel_async::AsyncConnection;
use jiff::{Timestamp, ToSpan};
use repaint_database::tables::{InfractionAction, InfractionFlag};

use super::{
    Infraction, Person, evidence_variables, infraction_variables, queries,
    queries::{NewInfraction, Removal},
};
use crate::{
    app::App,
    audit_log::{Actor, Event},
    handling::{Failure, Place},
};

/// The most that are ended at once. The rest follow the next time.
const BATCH: i64 = 100;

enum Ended {
    Now,
    /// It ended some other way, so there's nothing to note.
    Before,
    Later,
}

/// Ends every mute and ban that's due.
pub async fn end_punishments(app: &Arc<App>) -> Result<(), Failure> {
    // shortcut: PostgreSQL gets every server in one list, split it up past about 65,000.
    let guilds: Vec<_> = app
        .cache
        .guild_ids()
        .iter()
        .map(ToString::to_string)
        .collect();
    if guilds.is_empty() {
        return Ok(());
    }
    let mut connection = app.database.get().await?;
    let due = queries::due_removals(&mut connection, &guilds, BATCH).await?;
    drop(connection);
    for removal in due {
        end(app, &removal).await?;
    }
    Ok(())
}

async fn end(app: &Arc<App>, removal: &Removal) -> Result<(), Failure> {
    let is_mute = removal.action == InfractionAction::Mute;
    let ended = if is_mute {
        end_mute(app, removal).await?
    } else {
        lift_ban(app, removal).await?
    };
    if matches!(ended, Ended::Later) {
        return Ok(());
    }

    let myself = app.cache.me().map(|me| Arc::clone(&me.user));
    let Some(myself) = myself else { return Ok(()) };
    let mut connection = app.database.get().await?;
    let noted = connection
        .transaction(async |connection| {
            let is_taken = queries::take_removal(connection, removal).await?;
            if !is_taken || matches!(ended, Ended::Before) {
                return Ok(None);
            }
            let end = NewInfraction {
                guild_id: removal.guild_id,
                target_id: removal.target_id,
                executor_id: myself.id,
                action: if is_mute {
                    InfractionAction::Unmute
                } else {
                    InfractionAction::Unban
                },
                reason: Some(if is_mute {
                    "Mute expired."
                } else {
                    "Temporary ban expired."
                }),
                expires_at: None,
                flag: Some(InfractionFlag::Automatic),
                created_at: None,
                threshold_key: None,
                threshold_basis: None,
                audit_log_id: None,
            };
            queries::store_in(connection, end).await
        })
        .await
        .map_err(|error: diesel::result::Error| Failure::from(error))?;
    drop(connection);

    if let Some(infraction) = noted {
        app.audit
            .record(Event::punished(&infraction, Actor::repaint()));
        if let Err(failure) = announce(app, &infraction, Person::User(myself)).await {
            let place = Place::member(removal.guild_id, removal.target_id);
            app.report(&failure, "Could not log an expired punishment.", place);
        }
    }
    Ok(())
}

async fn lift_ban(app: &App, removal: &Removal) -> Result<Ended, Failure> {
    let reason = Some("Temporary ban expired.");
    let lifted = app
        .discord
        .remove_ban(removal.guild_id, removal.target_id, reason);
    match lifted.await {
        Ok(()) => Ok(Ended::Now),
        Err(error) if error.is_not_found() => Ok(Ended::Before),
        Err(error) => {
            let place = Place::member(removal.guild_id, removal.target_id);
            let operation = "Failed to remove an expired temporary ban.";
            app.report(&error.into(), operation, place);
            // It's tried again after the bans that can be lifted now.
            delay(app, removal, Timestamp::now() + 1.hour()).await
        }
    }
}

/// Discord ends timeouts itself, so this only checks that it did.
async fn end_mute(app: &App, removal: &Removal) -> Result<Ended, Failure> {
    let mut connection = app.database.get().await?;
    let mute = queries::find(&mut connection, removal.guild_id, removal.infraction_id).await?;
    let is_current = match &mute {
        Some(mute) => queries::is_current(&mut connection, mute).await?,
        None => false,
    };
    drop(connection);
    if !is_current {
        return Ok(Ended::Before);
    }

    let found = app
        .discord
        .fresh_member(removal.guild_id, removal.target_id);
    match found.await {
        // Someone set a later end in Discord without Repaint seeing it, so it waits for that.
        Ok(Some(member)) if member.is_timed_out() => {
            let end = member.timeout_end().unwrap_or_else(Timestamp::now);
            delay(app, removal, end).await
        }
        // The timeout of someone who left ends all the same.
        Ok(_) => Ok(Ended::Now),
        Err(error) => {
            let place = Place::member(removal.guild_id, removal.target_id);
            app.report(&error.into(), "Could not check an expired mute.", place);
            delay(app, removal, Timestamp::now() + 1.hour()).await
        }
    }
}

async fn delay(app: &App, removal: &Removal, at: Timestamp) -> Result<Ended, Failure> {
    let mut connection = app.database.get().await?;
    queries::delay_removal(&mut connection, removal, at).await?;
    Ok(Ended::Later)
}

async fn announce(app: &Arc<App>, end: &Infraction, myself: Person) -> Result<(), Failure> {
    let settings = app.settings.guild(end.guild_id).await?;
    let member = match end.action {
        InfractionAction::Unmute => app.discord.member(end.guild_id, end.target_id).await,
        _ => Ok(None),
    };
    let target = match member {
        Ok(Some(member)) => Person::Member(member),
        _ => {
            let user = app.discord.user(end.target_id).await?;
            Person::User(user.ok_or_else(|| Failure::Other("the user is gone".to_owned()))?)
        }
    };

    let mut variables = app.describe("executor", end.guild_id, &myself);
    variables.extend(app.describe("target", end.guild_id, &target));
    variables.extend(infraction_variables(end));
    variables.extend(evidence_variables("infraction_evidence", &[], 1));
    let (own, log, noted) = (Arc::clone(app), Arc::clone(&settings), end.clone());
    app.follow_up(end.guild_id, end.target_id, async move {
        own.log_punishment(&log, &noted, variables).await;
    });
    app.run_actions(&settings, end, &target, &myself);
    Ok(())
}
