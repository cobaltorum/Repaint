//! How much was moderated each day, which the dashboard's statistics show.

use std::collections::{BTreeMap, HashMap, hash_map};

use diesel::{ExpressionMethods, Insertable, upsert::excluded};
use diesel_async::RunQueryDsl;
use jiff::Timestamp;
use repaint_database::{
    Database,
    tables::{AuditActorType, ModerationSource, moderation_day},
};

use super::{Action, Actor, Event};
use crate::{handling::Failure, settings::Settings};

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
