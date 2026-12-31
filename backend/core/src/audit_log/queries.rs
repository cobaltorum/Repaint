use std::collections::BTreeMap;

use diesel::Insertable;
use diesel_async::{AsyncConnection, RunQueryDsl};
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
                let ids = next_ids(connection, guild_id, CountedTable::AuditEntry, *count).await?;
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
