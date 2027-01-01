//! Lists of the messages that weren't checked, by member, channel and hour.

use std::collections::{BTreeMap, HashSet};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, OptionalExtension,
    PgArrayExpressionMethods, QueryDsl, QueryResult, SelectableHelper,
    dsl::sql,
    sql_types::{Bool, Integer},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_config::{
    detection::{CaseSubject, Subject, SubjectKind},
    tiers::Limit,
};
use repaint_database::{
    CountedTable, next_id,
    tables::{
        DetectionCaseEventType, DetectionCaseStatus, DetectionGapReason, DetectionSubjectType,
        detection_case, detection_case_event, detection_case_signal, detection_signal,
        detection_skip, detection_skip_day, detection_skip_total,
    },
};
use serde_json::{Value, json};

use super::cases::{Actor, Case, EVENT_BYTES, Work, json_bytes, millisecond, utc_day};
use crate::lib::{
    utils::{ChannelId, GuildId, MessageId, UserId, created_at},
    variables::iso,
};

/// The input that a skipped message's text is.
pub const MESSAGE_TEXT: &str = "message_text";

/// The most messages in one row, and named in one note.
const MAX_ROW_MESSAGES: usize = 500;
/// The most rows and notes that a new case reads.
const MAX_OPENING_ROWS: i64 = 200;
const MAX_OPENING_NOTES: usize = 50;
const DROP_BATCH: i64 = 100;
/// How much of their share the lists may keep once they went over it.
const SHARE_TARGET: f64 = 0.9;
const HOUR: i64 = 3_600_000;

const ROW_BYTES: i32 = 256;
const ID_BYTES: i32 = 24;
const DAY_BYTES: i64 = 128;

/// A message that wasn't checked, and why.
#[derive(Clone, Copy, Debug)]
pub struct SkippedMessage {
    pub message_id: MessageId,
    pub member_id: UserId,
    pub channel_id: ChannelId,
    pub reason: DetectionGapReason,
}

/// Skipped messages with the same author, channel, hour and reason.
#[derive(Clone)]
struct Group {
    member_id: String,
    channel_id: String,
    hour: Timestamp,
    reason: DetectionGapReason,
    ids: Vec<String>,
}

#[derive(Clone, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = detection_skip)]
struct Row {
    id: i32,
    channel_id: String,
    hour: Timestamp,
    reason: DetectionGapReason,
    part: i32,
    message_ids: Option<Vec<String>>,
    size: i32,
}

/// The hour a message was posted in.
fn message_hour(id: MessageId) -> Timestamp {
    millisecond(created_at(id) / HOUR * HOUR)
}

/// Lists messages that weren't checked, and notes them on the open cases they're about. Returns
/// whether some didn't fit in the storage.
pub async fn record(work: &mut Work<'_>, skips: &[SkippedMessage]) -> QueryResult<bool> {
    let mut groups: Vec<Group> = Vec::new();
    for skip in skips {
        let hour = message_hour(skip.message_id);
        let id = skip.message_id.to_string();
        let member_id = skip.member_id.to_string();
        let channel_id = skip.channel_id.to_string();
        let known = groups.iter_mut().find(|group| {
            group.member_id == member_id
                && group.channel_id == channel_id
                && group.hour == hour
                && group.reason == skip.reason
        });

        match known {
            Some(group) if group.ids.contains(&id) => {}
            Some(group) => group.ids.push(id),
            None => groups.push(Group {
                member_id,
                channel_id,
                hour,
                reason: skip.reason,
                ids: vec![id],
            }),
        }
    }

    let mut listed = Vec::new();
    let mut is_full = false;
    let mut added = 0;
    for mut group in groups {
        match list(work, &mut group).await? {
            None => is_full = true,
            Some(0) => {}
            Some(bytes) => {
                added += bytes;
                listed.push(group);
            }
        }
    }

    note_on_open_cases(work, &listed).await?;
    add_listed(work, added).await?;
    keep_within_share(work).await?;

    Ok(is_full)
}

/// Adds a group's new messages to its rows, and leaves only those in it.
///
/// # Returns
///
/// How many bytes that took, or none when there's no room.
async fn list(work: &mut Work<'_>, group: &mut Group) -> QueryResult<Option<i64>> {
    use detection_skip as skip;

    let guild_id = &work.context.guild_id;
    let last: Option<Row> = skip::table
        .filter(skip::guild_id.eq(guild_id))
        .filter(skip::member_id.eq(&group.member_id))
        .filter(skip::channel_id.eq(&group.channel_id))
        .filter(skip::hour.eq(group.hour))
        .filter(skip::reason.eq(group.reason))
        .order(skip::part.desc())
        .select(Row::as_select())
        .first(work.connection)
        .await
        .optional()?;

    let mut known = last
        .as_ref()
        .and_then(|row| row.message_ids.clone())
        .unwrap_or_default();
    group.ids.retain(|id| !known.contains(id));
    if group.ids.is_empty() {
        return Ok(Some(0));
    }

    let room = match &last {
        Some(_) => MAX_ROW_MESSAGES.saturating_sub(known.len()),
        None => 0,
    };
    let (appended, rest) = group.ids.split_at(room.min(group.ids.len()));
    let rows = rest.chunks(MAX_ROW_MESSAGES);
    let bytes =
        group.ids.len() as i64 * i64::from(ID_BYTES) + rows.len() as i64 * i64::from(ROW_BYTES);
    if work.used_bytes + bytes > work.context.limit(Limit::DetectionStorageBytes) {
        let count = group.ids.len() as i32;
        count_dropped(work, &[(group.hour, group.reason, count)]).await?;
        return Ok(None);
    }

    if let Some(row) = &last
        && !appended.is_empty()
    {
        known.extend_from_slice(appended);
        diesel::update(skip::table.find((guild_id, row.id)))
            .set((
                skip::message_ids.eq(known),
                skip::size.eq(row.size + appended.len() as i32 * ID_BYTES),
            ))
            .execute(work.connection)
            .await?;
    }

    let first = last.map_or(0, |row| row.part + 1);
    for (part, ids) in (first..).zip(rows) {
        let id = next_id(work.connection, guild_id, CountedTable::DetectionSkip).await?;
        diesel::insert_into(skip::table)
            .values((
                skip::guild_id.eq(guild_id),
                skip::id.eq(id),
                skip::member_id.eq(&group.member_id),
                skip::channel_id.eq(&group.channel_id),
                skip::hour.eq(group.hour),
                skip::reason.eq(group.reason),
                skip::part.eq(part),
                skip::message_ids.eq(ids),
                skip::created_at.eq(work.context.now),
                skip::size.eq(ROW_BYTES + ids.len() as i32 * ID_BYTES),
            ))
            .execute(work.connection)
            .await?;
    }

    work.used_bytes += bytes;

    Ok(Some(bytes))
}

/// Notes on a new case which messages about the same weren't checked.
pub async fn note_on_new_case(
    work: &mut Work<'_>,
    case: &Case,
    arrived: &[i32],
    is_member_flow: bool,
) -> QueryResult<()> {
    use detection_skip as skip;

    let id = &case.subject_id;
    let mut found = skip::table
        .filter(skip::guild_id.eq(&work.context.guild_id))
        .order((skip::hour.desc(), skip::created_at.desc()))
        .limit(MAX_OPENING_ROWS)
        .select(Row::as_select())
        .into_boxed();

    let mut message = None;
    found = match case.subject_type {
        DetectionSubjectType::Member if is_member_flow => found.filter(skip::member_id.eq(id)),
        DetectionSubjectType::Channel => found.filter(skip::channel_id.eq(id)),
        DetectionSubjectType::Message => {
            let Ok(known) = id.parse() else {
                return Ok(());
            };

            message = Some(id);

            if let Some(member) = &case.member_id {
                found = found.filter(skip::member_id.eq(member));
            }

            found
                .filter(skip::hour.eq(message_hour(known)))
                .filter(skip::message_ids.contains(vec![id]))
        }
        DetectionSubjectType::Member | DetectionSubjectType::Server => return Ok(()),
    };
    let rows = found.load(work.connection).await?;
    if rows.is_empty() {
        return Ok(());
    }

    let held = held_elsewhere(work, case, arrived).await?;
    let notes = rows.into_iter().map(|row| {
        let ids = match message {
            Some(id) => vec![id.clone()],
            None => row.message_ids.unwrap_or_default(),
        };
        Group {
            member_id: String::new(),
            channel_id: row.channel_id,
            hour: row.hour,
            reason: row.reason,
            ids: ids.into_iter().filter(|id| !held.contains(id)).collect(),
        }
    });

    let mut notes = merge(notes);
    notes.truncate(MAX_OPENING_NOTES);

    for note in notes.iter().rev() {
        write_note(work, case, note).await?;
    }

    Ok(())
}

/// Gets the messages that signals of any case are about already, besides those joining now.
async fn held_elsewhere(
    work: &mut Work<'_>,
    case: &Case,
    arrived: &[i32],
) -> QueryResult<HashSet<String>> {
    use detection_case_signal as link;
    use detection_signal as signal;

    let guild_id = &work.context.guild_id;
    let mut found = link::table
        .inner_join(
            signal::table.on(signal::guild_id
                .eq(link::guild_id)
                .and(signal::id.eq(link::signal_id))),
        )
        .filter(link::guild_id.eq(guild_id))
        .filter(signal::subject_type.eq(DetectionSubjectType::Message))
        .select(signal::subject_id)
        .distinct()
        .into_boxed();

    found = match case.subject_type {
        DetectionSubjectType::Member => found.filter(signal::member_id.eq(&case.subject_id)),
        DetectionSubjectType::Channel => found.filter(signal::channel_id.eq(&case.subject_id)),
        _ => found.filter(signal::subject_id.eq(&case.subject_id)),
    };
    let held: Vec<String> = found.load(work.connection).await?;
    let own: Vec<String> = signal::table
        .filter(signal::guild_id.eq(guild_id))
        .filter(signal::id.eq_any(arrived))
        .filter(signal::subject_type.eq(DetectionSubjectType::Message))
        .select(signal::subject_id)
        .load(work.connection)
        .await?;

    Ok(held.into_iter().filter(|id| !own.contains(id)).collect())
}

/// Takes messages off the lists, since they were checked after all.
pub async fn unlist(
    work: &mut Work<'_>,
    messages: &[(MessageId, UserId, ChannelId)],
) -> QueryResult<()> {
    use detection_skip as skip;

    let guild_id = &work.context.guild_id;
    for (message_id, member_id, channel_id) in messages {
        let id = message_id.to_string();
        let rows: Vec<Row> = skip::table
            .filter(skip::guild_id.eq(guild_id))
            .filter(skip::member_id.eq(member_id.to_string()))
            .filter(skip::channel_id.eq(channel_id.to_string()))
            .filter(skip::hour.eq(message_hour(*message_id)))
            .filter(skip::message_ids.contains(vec![&id]))
            .select(Row::as_select())
            .load(work.connection)
            .await?;

        for mut row in rows {
            let mut kept = row.message_ids.take().unwrap_or_default();
            kept.retain(|known| *known != id);
            if kept.is_empty() {
                remove(work, &[row]).await?;
                continue;
            }

            diesel::update(skip::table.find((guild_id, row.id)))
                .set((
                    skip::message_ids.eq(kept),
                    skip::size.eq(row.size - ID_BYTES),
                ))
                .execute(work.connection)
                .await?;
            work.used_bytes -= i64::from(ID_BYTES);
            add_listed(work, -i64::from(ID_BYTES)).await?;
        }
    }

    Ok(())
}

/// Gets why messages weren't checked, as far as they're listed.
pub async fn reasons(
    connection: &mut AsyncPgConnection,
    guild_id: GuildId,
    messages: &[(MessageId, Option<UserId>)],
) -> QueryResult<Vec<DetectionGapReason>> {
    use detection_skip as skip;

    let mut reasons = Vec::new();
    for (id, author) in messages {
        let mut found = skip::table
            .filter(skip::guild_id.eq(guild_id.to_string()))
            .filter(skip::hour.eq(message_hour(*id)))
            .filter(skip::message_ids.contains(vec![id.to_string()]))
            .select(skip::reason)
            .distinct()
            .into_boxed();

        if let Some(author) = author {
            found = found.filter(skip::member_id.eq(author.to_string()));
        }

        let found: Vec<DetectionGapReason> = found.load(connection).await?;

        for reason in found {
            if !reasons.contains(&reason) {
                reasons.push(reason);
            }
        }
    }

    Ok(reasons)
}

/// Counts the skipped messages that aren't listed one by one any more.
pub async fn unlisted(connection: &mut AsyncPgConnection, guild_id: GuildId) -> QueryResult<i64> {
    let count: Option<i64> = detection_skip_day::table
        .filter(detection_skip_day::guild_id.eq(guild_id.to_string()))
        .select(diesel::dsl::sum(detection_skip_day::messages))
        .first(connection)
        .await?;
    Ok(count.unwrap_or_default())
}

/// Shortens old lists to how many messages they had. Returns how many rows went.
pub async fn shorten(work: &mut Work<'_>, before: Timestamp, limit: i64) -> QueryResult<usize> {
    let rows = oldest(work, limit, Some(before)).await?;
    drop_rows(work, &rows).await?;
    Ok(rows.len())
}

/// Deletes lists that are too old, and the counts of those days.
pub async fn expire(work: &mut Work<'_>, before: Timestamp, limit: i64) -> QueryResult<usize> {
    let rows = oldest(work, limit, Some(before)).await?;
    remove(work, &rows).await?;
    let days = diesel::delete(detection_skip_day::table)
        .filter(detection_skip_day::guild_id.eq(&work.context.guild_id))
        .filter(detection_skip_day::day.lt(utc_day(before)))
        .execute(work.connection)
        .await?;
    work.used_bytes -= days as i64 * DAY_BYTES;

    Ok(rows.len())
}

/// Joins notes about the same channel, hour and reason.
fn merge(notes: impl Iterator<Item = Group>) -> Vec<Group> {
    let mut merged: Vec<Group> = Vec::new();
    for note in notes.filter(|note| !note.ids.is_empty()) {
        let known = merged.iter_mut().find(|known| {
            known.channel_id == note.channel_id
                && known.hour == note.hour
                && known.reason == note.reason
        });
        match known {
            Some(known) => known.ids.extend(note.ids),
            None => merged.push(note),
        }
    }

    merged
}

async fn note_on_open_cases(work: &mut Work<'_>, groups: &[Group]) -> QueryResult<()> {
    if groups.is_empty() {
        return Ok(());
    }

    let members = groups.iter().map(|group| &group.member_id);
    let channels = groups.iter().map(|group| &group.channel_id);
    let messages = groups.iter().flat_map(|group| &group.ids);
    let is_about = |kind, ids: Vec<&String>| {
        let ids: Vec<String> = ids.into_iter().cloned().collect();
        detection_case::subject_type
            .eq(kind)
            .and(detection_case::subject_id.eq_any(ids))
    };

    let cases: Vec<Case> = detection_case::table
        .filter(detection_case::guild_id.eq(&work.context.guild_id))
        .filter(detection_case::status.eq(DetectionCaseStatus::Open))
        .filter(
            is_about(DetectionSubjectType::Member, members.collect())
                .or(is_about(DetectionSubjectType::Channel, channels.collect()))
                .or(is_about(DetectionSubjectType::Message, messages.collect())),
        )
        .select(Case::as_select())
        .load(work.connection)
        .await?;

    for case in cases {
        let gathers_by = work.context.case_subject(&case);
        let notes = groups
            .iter()
            .filter_map(|group| note_for(&case, gathers_by, group));
        for note in merge(notes) {
            write_note(work, &case, &note).await?;
        }
    }

    Ok(())
}

/// What a case should say about a group, if it's about the case.
fn note_for(case: &Case, gathers_by: CaseSubject, group: &Group) -> Option<Group> {
    match case.subject_type {
        DetectionSubjectType::Channel => {
            (group.channel_id == case.subject_id).then(|| group.clone())
        }
        DetectionSubjectType::Message => group.ids.contains(&case.subject_id).then(|| Group {
            ids: vec![case.subject_id.clone()],
            ..group.clone()
        }),
        // A message only counts toward its author's case in a flow that gathers by member.
        _ => {
            let about = gathers_by.of(&Subject {
                kind: SubjectKind::Message,
                id: group.ids.first()?.clone(),
                member_id: Some(group.member_id.clone()),
            });
            case.is_about(&about).then(|| group.clone())
        }
    }
}

/// Writes which messages weren't checked into a case's history, in the hour's own entry.
async fn write_note(work: &mut Work<'_>, case: &Case, note: &Group) -> QueryResult<()> {
    use detection_case_event as event;

    let guild_id = &work.context.guild_id;
    let hour = iso(note.hour);
    let is_same = sql::<Bool>(r#""data" @> "#).bind::<diesel::sql_types::Jsonb, _>(json!({
        "input": MESSAGE_TEXT,
        "reason": note.reason.name(),
        "channel_id": note.channel_id,
        "hour": hour,
    }));

    let entry: Option<(i32, Value, i32)> = event::table
        .filter(event::guild_id.eq(guild_id))
        .filter(event::case_id.eq(case.id))
        .filter(event::type_.eq(DetectionCaseEventType::CoverageGap))
        .filter(is_same)
        .select((event::id, event::data, event::size))
        .first(work.connection)
        .await
        .optional()?;
    let Some((id, mut data, size)) = entry else {
        let listed = &note.ids[..note.ids.len().min(MAX_ROW_MESSAGES)];
        let data = json!({
            "input": MESSAGE_TEXT,
            "reason": note.reason.name(),
            "producer": "content",
            "observed_at": iso(work.context.now),
            "channel_id": note.channel_id,
            "hour": hour,
            "messages": listed,
            "count": note.ids.len(),
        });

        let kind = DetectionCaseEventType::CoverageGap;

        return work.write_event(case, kind, &Actor::SYSTEM, data).await;
    };

    let mut messages: Vec<String> = data["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();

    let fresh: Vec<_> = note
        .ids
        .iter()
        .filter(|id| !messages.contains(*id))
        .cloned()
        .collect();
    if fresh.is_empty() {
        return Ok(());
    }

    let counted = data["count"].as_u64().unwrap_or(messages.len() as u64);
    data["count"] = json!(counted + fresh.len() as u64);
    messages.extend(fresh);
    messages.truncate(MAX_ROW_MESSAGES);

    data["messages"] = json!(messages);
    let new_size = EVENT_BYTES + json_bytes(&data);
    diesel::update(event::table.find((guild_id, id)))
        .set((event::data.eq(data), event::size.eq(new_size)))
        .execute(work.connection)
        .await?;
    work.used_bytes += i64::from(new_size - size);

    Ok(())
}

/// Shortens the oldest lists once they take more than their share of the storage.
async fn keep_within_share(work: &mut Work<'_>) -> QueryResult<()> {
    let context = work.context;
    let percent = context.detection().content_analysis.skipped_storage_percent;
    let share = context.limit(Limit::DetectionStorageBytes) as f64 * percent as f64 / 100.0;
    let total: Option<i32> = detection_skip_total::table
        .find(&context.guild_id)
        .select(detection_skip_total::bytes)
        .first(work.connection)
        .await
        .optional()?;

    let mut over = f64::from(total.unwrap_or_default()) - share;
    if over <= 0.0 {
        return Ok(());
    }

    over += share * (1.0 - SHARE_TARGET);

    while over > 0.0 {
        let mut rows = oldest(work, DROP_BATCH, None).await?;
        if rows.is_empty() {
            break;
        }

        rows.retain(|row| {
            let is_over = over > 0.0;
            if is_over {
                over -= f64::from(row.size);
            }
            is_over
        });
        drop_rows(work, &rows).await?;
    }

    Ok(())
}

async fn oldest(
    work: &mut Work<'_>,
    limit: i64,
    before: Option<Timestamp>,
) -> QueryResult<Vec<Row>> {
    let mut found = detection_skip::table
        .filter(detection_skip::guild_id.eq(&work.context.guild_id))
        .order((detection_skip::created_at, detection_skip::id))
        .limit(limit)
        .select(Row::as_select())
        .into_boxed();

    if let Some(before) = before {
        found = found.filter(detection_skip::created_at.lt(before));
    }

    found.load(work.connection).await
}

async fn drop_rows(work: &mut Work<'_>, rows: &[Row]) -> QueryResult<()> {
    let counts = rows.iter().map(|row| {
        let count = row.message_ids.as_ref().map_or(0, Vec::len);
        (row.hour, row.reason, count as i32)
    });
    count_dropped(work, &counts.collect::<Vec<_>>()).await?;
    remove(work, rows).await
}

async fn remove(work: &mut Work<'_>, rows: &[Row]) -> QueryResult<()> {
    if rows.is_empty() {
        return Ok(());
    }

    let ids = rows.iter().map(|row| row.id);
    diesel::delete(detection_skip::table)
        .filter(detection_skip::guild_id.eq(&work.context.guild_id))
        .filter(detection_skip::id.eq_any(ids))
        .execute(work.connection)
        .await?;
    let bytes: i64 = rows.iter().map(|row| i64::from(row.size)).sum();
    work.used_bytes -= bytes;

    add_listed(work, -bytes).await
}

/// Counts messages that aren't listed, by day and reason.
async fn count_dropped(
    work: &mut Work<'_>,
    rows: &[(Timestamp, DetectionGapReason, i32)],
) -> QueryResult<()> {
    use detection_skip_day as day;

    let mut days: BTreeMap<(String, &str), (DetectionGapReason, i32)> = BTreeMap::new();
    for (hour, reason, count) in rows {
        let key = (utc_day(*hour), reason.name());
        days.entry(key).or_insert((*reason, 0)).1 += count;
    }

    for ((name, _), (reason, count)) in days {
        let messages: i32 = diesel::insert_into(day::table)
            .values((
                day::guild_id.eq(&work.context.guild_id),
                day::day.eq(name),
                day::reason.eq(reason),
                day::messages.eq(count),
            ))
            .on_conflict((day::guild_id, day::day, day::reason))
            .do_update()
            .set(day::messages.eq(day::messages + count))
            .returning(day::messages)
            .get_result(work.connection)
            .await?;

        // A row that holds only these is new.
        if messages == count {
            work.used_bytes += DAY_BYTES;
        }
    }

    Ok(())
}

/// Keeps count of how much the lists take.
async fn add_listed(work: &mut Work<'_>, change: i64) -> QueryResult<()> {
    use detection_skip_total as total;

    if change == 0 {
        return Ok(());
    }

    let change = change as i32;
    let bytes = sql::<Integer>(r#"greatest(0, "DetectionSkipTotal"."bytes" + "#)
        .bind::<Integer, _>(change)
        .sql(")");

    diesel::insert_into(total::table)
        .values((
            total::guild_id.eq(&work.context.guild_id),
            total::bytes.eq(change.max(0)),
        ))
        .on_conflict(total::guild_id)
        .do_update()
        .set(total::bytes.eq(bytes))
        .execute(work.connection)
        .await
        .map(drop)
}
