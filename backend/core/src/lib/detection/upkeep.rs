//! Ends and deletes what's too old, and makes room when a server's storage fills up.

use std::{collections::HashSet, sync::Arc};

use diesel::{
    ExpressionMethods, QueryDsl, QueryResult, QueryableByName, SelectableHelper, sql_query,
    sql_types::{Array, BigInt, Integer, Nullable, Text, Timestamptz},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::{Timestamp, ToSpan};
use repaint_config::tiers::{Limit, MAX_EVIDENCE_CONTENT_DAYS, Tier};
use repaint_database::tables::{DetectionCaseStatus, UsageKind, detection_case, moderation_day};

use super::{
    cases::{Case, Work, utc_day},
    skips,
};
use crate::{
    app::App,
    lib::{
        handling::Failure,
        media::{CleanupPlan, queries::guilds_above},
        settings::GuildSettings,
    },
};

const BATCH: i64 = 200;
const CASE_BATCH: i64 = 25;
/// How long gaps are kept even when room is needed, in hours.
const MIN_GAP_HOURS: i64 = 24;

/// Signals that no case has.
const UNUSED: &str = r#"NOT EXISTS (SELECT 1 FROM "DetectionCaseSignal" link
    WHERE link.guild_id = signal.guild_id AND link.signal_id = signal.id)"#;

/// Signals that keep a pending report from showing what nobody may see.
const HIDES_REPORTED: &str = r#"(signal.subject_type = 'Message'
    AND jsonb_exists(signal.evidence, 'withheld')
    AND EXISTS (SELECT 1 FROM "MessageReport" report
        WHERE report.guild_id = signal.guild_id AND report.status = 'Pending'
            AND (report.message_id = signal.subject_id
                OR report.reference_id = signal.subject_id)))"#;

const IN_OPEN_CASE: &str = r#"EXISTS (SELECT 1 FROM "DetectionCaseSignal" link
    JOIN "DetectionCase" opened
        ON opened.guild_id = link.guild_id AND opened.id = link.case_id
    WHERE link.guild_id = signal.guild_id AND link.signal_id = signal.id
        AND opened.status = 'Open')"#;

#[derive(QueryableByName)]
pub(super) struct Sized {
    #[diesel(sql_type = Integer)]
    size: i32,
}

#[derive(QueryableByName)]
struct Server {
    #[diesel(sql_type = Text)]
    guild_id: String,
}

impl Work<'_> {
    /// Counts deleted rows out of the storage, and returns how many there were.
    pub(super) fn free(&mut self, rows: &[Sized]) -> usize {
        self.used_bytes -= rows.iter().map(|row| i64::from(row.size)).sum::<i64>();
        rows.len()
    }

    /// Deletes signals that no case has.
    async fn delete_unused(
        &mut self,
        created_before: Option<Timestamp>,
        expired_by: Option<Timestamp>,
    ) -> QueryResult<usize> {
        let rows = sql_query(format!(
            r#"DELETE FROM "DetectionSignal" WHERE guild_id = $1 AND id IN (
                SELECT id FROM "DetectionSignal" signal
                WHERE guild_id = $1 AND {UNUSED} AND NOT {HIDES_REPORTED}
                    AND ($2 IS NULL OR created_at < $2) AND ($3 IS NULL OR expires_at <= $3)
                ORDER BY created_at LIMIT $4) RETURNING size"#
        ))
        .bind::<Text, _>(&self.context.guild_id)
        .bind::<Nullable<Timestamptz>, _>(created_before)
        .bind::<Nullable<Timestamptz>, _>(expired_by)
        .bind::<BigInt, _>(BATCH)
        .load::<Sized>(self.connection)
        .await?;

        Ok(self.free(&rows))
    }

    async fn delete_gaps(&mut self, before: Timestamp) -> QueryResult<usize> {
        self.delete_oldest("DetectionGap", "created_at", before)
            .await
    }

    /// Forgets the names that members had.
    async fn delete_names(&mut self, before: Timestamp) -> QueryResult<usize> {
        self.delete_oldest("DetectionName", "first_seen_at", before)
            .await
    }

    async fn delete_oldest(
        &mut self,
        table: &str,
        column: &str,
        before: Timestamp,
    ) -> QueryResult<usize> {
        let rows = sql_query(format!(
            r#"DELETE FROM "{table}" WHERE guild_id = $1 AND id IN (
                SELECT id FROM "{table}" WHERE guild_id = $1 AND {column} < $2
                ORDER BY {column} LIMIT $3) RETURNING size"#
        ))
        .bind::<Text, _>(&self.context.guild_id)
        .bind::<Timestamptz, _>(before)
        .bind::<BigInt, _>(BATCH)
        .load::<Sized>(self.connection)
        .await?;

        Ok(self.free(&rows))
    }

    /// Removes what was written from signals that no open case has, by when they were seen or
    /// stored.
    async fn strip_content(
        &mut self,
        (column, before): (&str, Option<Timestamp>),
        only_in_cases: bool,
    ) -> QueryResult<usize> {
        let in_cases = if only_in_cases {
            format!("AND NOT ({UNUSED})")
        } else {
            String::new()
        };

        // `old` still has the sizes from before.
        let rows = sql_query(format!(
            r#"UPDATE "DetectionSignal" changed SET content = NULL,
                    evidence = changed.evidence - 'media', content_removed_at = $3,
                    size = changed.size - changed.content_size, content_size = 0
                FROM (SELECT id, content_size FROM "DetectionSignal" signal
                    WHERE guild_id = $1
                        AND (content IS NOT NULL OR jsonb_exists(evidence, 'media'))
                        AND NOT {IN_OPEN_CASE} {in_cases} AND ($2 IS NULL OR {column} < $2)
                    ORDER BY created_at LIMIT $4) old
                WHERE changed.guild_id = $1 AND changed.id = old.id
                RETURNING old.content_size AS size"#
        ))
        .bind::<Text, _>(&self.context.guild_id)
        .bind::<Nullable<Timestamptz>, _>(before)
        .bind::<Timestamptz, _>(self.context.now)
        .bind::<BigInt, _>(BATCH)
        .load::<Sized>(self.connection)
        .await?;

        Ok(self.free(&rows))
    }

    /// Deletes closed cases that have nothing left to do, with everything in them.
    async fn delete_closed(&mut self, before: Option<Timestamp>) -> QueryResult<usize> {
        let guild_id = &self.context.guild_id;
        let ids: Vec<CaseId> = sql_query(
            r#"SELECT id FROM "DetectionCase" closed
                WHERE guild_id = $1 AND status != 'Open' AND ($2 IS NULL OR closed_at < $2)
                    AND NOT EXISTS (SELECT 1 FROM "DetectionAction" action
                        WHERE action.guild_id = closed.guild_id AND action.case_id = closed.id
                            AND (action.status IN ('Pending', 'Running')
                                OR action.undo_status IN ('Pending', 'Running')))
                ORDER BY closed_at LIMIT $3"#,
        )
        .bind::<Text, _>(guild_id)
        .bind::<Nullable<Timestamptz>, _>(before)
        .bind::<BigInt, _>(CASE_BATCH)
        .load(self.connection)
        .await?;

        let ids: Vec<i32> = ids.into_iter().map(|case| case.id).collect();
        if ids.is_empty() {
            return Ok(0);
        }

        let links: Vec<CaseId> = sql_query(
            r#"DELETE FROM "DetectionCaseSignal" WHERE guild_id = $1 AND case_id = ANY($2)
                RETURNING signal_id AS id"#,
        )
        .bind::<Text, _>(guild_id)
        .bind::<Array<Integer>, _>(&ids)
        .load(self.connection)
        .await?;

        let signals: Vec<i32> = links.into_iter().map(|signal| signal.id).collect();
        let mut gone = Vec::new();
        for (table, column) in [
            ("DetectionCaseEvent", "case_id"),
            ("DetectionAction", "case_id"),
            ("DetectionCase", "id"),
        ] {
            let rows = sql_query(format!(
                r#"DELETE FROM "{table}" WHERE guild_id = $1 AND {column} = ANY($2)
                    RETURNING size"#
            ))
            .bind::<Text, _>(guild_id)
            .bind::<Array<Integer>, _>(&ids)
            .load::<Sized>(self.connection)
            .await?;

            gone.extend(rows);
        }

        // Those that still count stay, so that they aren't forgotten as used.
        let rows = sql_query(format!(
            r#"DELETE FROM "DetectionSignal" signal
                WHERE guild_id = $1 AND id = ANY($2) AND expires_at <= $3 AND {UNUSED}
                    AND NOT {HIDES_REPORTED}
                RETURNING size"#
        ))
        .bind::<Text, _>(guild_id)
        .bind::<Array<Integer>, _>(&signals)
        .bind::<Timestamptz, _>(self.context.now)
        .load::<Sized>(self.connection)
        .await?;

        gone.extend(rows);
        self.free(&gone);

        Ok(ids.len())
    }
}

#[derive(QueryableByName)]
struct CaseId {
    #[diesel(sql_type = Integer)]
    id: i32,
}

/// Something a cleanup deletes, in the order it goes.
#[derive(Clone, Copy)]
enum Step {
    UnusedSignals,
    Gaps,
    Skips,
    Content,
    Names,
    Cases,
}

const STEPS: [Step; 6] = [
    Step::UnusedSignals,
    Step::Gaps,
    Step::Skips,
    Step::Content,
    Step::Names,
    Step::Cases,
];

async fn clean_step(
    work: &mut Work<'_>,
    step: Step,
    cutoff: Option<Timestamp>,
) -> QueryResult<usize> {
    let now = work.context.now;
    let newest = now - MIN_GAP_HOURS.hours();
    let before = cutoff.map_or(newest, |cutoff| cutoff.min(newest));

    match step {
        Step::UnusedSignals => work.delete_unused(cutoff, Some(now)).await,
        Step::Gaps => work.delete_gaps(before).await,
        Step::Skips => skips::shorten(work, before, BATCH).await,
        Step::Content => work.strip_content(("created_at", cutoff), true).await,
        Step::Names => work.delete_names(cutoff.unwrap_or(now)).await,
        Step::Cases => work.delete_closed(cutoff).await,
    }
}

/// Finds the servers where something is too old, going by the plan that keeps things shortest.
/// Actions started before `interrupted` stopped halfway.
pub async fn find_due(
    connection: &mut AsyncPgConnection,
    interrupted: Timestamp,
) -> QueryResult<Vec<String>> {
    let now = Timestamp::now();
    let shortest = |limit: Limit| {
        let days = Tier::ALL.iter().map(|tier| limit.on(*tier)).min();
        days.unwrap_or_default()
    };
    let ago = |days: i64| now - (days * 24).hours();
    let days = shortest(Limit::SignalRetentionDays);
    let servers: Vec<Server> = sql_query(
        r#"SELECT guild_id FROM "DetectionCase"
                WHERE status = 'Open' AND (next_expiry_at <= $1 OR opened_at <= $2)
            UNION SELECT guild_id FROM "DetectionSignal"
                WHERE created_at < $3 OR (content IS NOT NULL AND observed_at < $4)
            UNION SELECT guild_id FROM "DetectionGap" WHERE created_at < $3
            UNION SELECT guild_id FROM "DetectionSkip" WHERE created_at < $3
            UNION SELECT guild_id FROM "DetectionSkipDay" WHERE day < $5
            UNION SELECT guild_id FROM "DetectionAction"
                WHERE (status = 'Running' AND started_at < $6)
                    OR (undo_status = 'Running' AND undo_started_at < $6)"#,
    )
    .bind::<Timestamptz, _>(now)
    .bind::<Timestamptz, _>(ago(shortest(Limit::CaseAgeDays)))
    .bind::<Timestamptz, _>(ago(days))
    .bind::<Timestamptz, _>(ago(days.min(MAX_EVIDENCE_CONTENT_DAYS)))
    .bind::<Text, _>(utc_day(ago(days)))
    .bind::<Timestamptz, _>(interrupted)
    .load(connection)
    .await?;

    Ok(servers.into_iter().map(|server| server.guild_id).collect())
}

/// Finds the servers that keep something by the day.
pub async fn find_daily(connection: &mut AsyncPgConnection) -> QueryResult<Vec<String>> {
    let servers: Vec<Server> = sql_query(
        r#"SELECT guild_id FROM "DetectionName" UNION SELECT guild_id FROM "DetectionFlowDay"
            UNION SELECT guild_id FROM "DetectionKindDay"
            UNION SELECT guild_id FROM "ModerationDay""#,
    )
    .load(connection)
    .await?;
    Ok(servers.into_iter().map(|server| server.guild_id).collect())
}

/// Finds the servers that may have to make room. Cleanup rules start at half of a quota at the
/// earliest, so smaller ones never need a look.
pub async fn find_large(connection: &mut AsyncPgConnection) -> QueryResult<Vec<String>> {
    let quotas = Tier::ALL
        .iter()
        .map(|tier| Limit::DetectionStorageBytes.on(*tier));
    let smallest = quotas.min().unwrap_or_default();
    guilds_above(connection, UsageKind::Detection, smallest / 2).await
}

impl App {
    /// Expires a server's cases and deletes what its plan doesn't keep any longer.
    pub async fn expire_detection(&self, settings: &Arc<GuildSettings>) -> Result<(), Failure> {
        change_cases!(self, settings, |work| {
            work.expire_overdue().await?;
            let due: Vec<Case> = detection_case::table
                .filter(detection_case::guild_id.eq(&work.context.guild_id))
                .filter(detection_case::status.eq(DetectionCaseStatus::Open))
                .filter(detection_case::next_expiry_at.le(work.context.now))
                .limit(BATCH)
                .select(Case::as_select())
                .load(work.connection)
                .await?;
            for case in &due {
                work.refresh(case).await?;
            }
            Ok(())
        })?;

        let days = settings.limit(Limit::SignalRetentionDays);
        let ago = |days: i64| Timestamp::now() - (days * 24).hours();
        let records = ago(days);
        let content = ago(days.min(MAX_EVIDENCE_CONTENT_DAYS));
        for step in [Step::UnusedSignals, Step::Gaps, Step::Content, Step::Skips] {
            loop {
                let count = change_cases!(self, settings, |work| {
                    match step {
                        Step::UnusedSignals => work.delete_unused(Some(records), None).await,
                        Step::Gaps => work.delete_gaps(records).await,
                        Step::Content => {
                            work.strip_content(("observed_at", Some(content)), false)
                                .await
                        }
                        _ => skips::expire(work, records, BATCH).await,
                    }
                })?;
                if count < BATCH as usize {
                    break;
                }
            }
        }

        Ok(())
    }

    /// Deletes the names and daily totals that a server doesn't keep any longer.
    pub async fn expire_detection_days(
        &self,
        settings: &Arc<GuildSettings>,
    ) -> Result<(), Failure> {
        let detection = &settings.data.detection;
        let names = Timestamp::now() - (detection.account_content.history_days * 24).hours();
        loop {
            let count = change_cases!(self, settings, |work| { work.delete_names(names).await })?;
            if count < BATCH as usize {
                break;
            }
        }

        change_cases!(self, settings, |work| {
            // Keeping none leaves nothing, not even today's.
            let kept = work.context.detection().statistics_days;
            let from = utc_day(work.context.now - ((kept - 1) * 24).hours());
            for table in ["DetectionFlowDay", "DetectionKindDay"] {
                let rows = sql_query(format!(
                    r#"DELETE FROM "{table}" WHERE guild_id = $1 AND day < $2 RETURNING size"#
                ))
                .bind::<Text, _>(&work.context.guild_id)
                .bind::<Text, _>(&from)
                .load::<Sized>(work.connection)
                .await?;
                work.free(&rows);
            }
            diesel::delete(moderation_day::table)
                .filter(moderation_day::guild_id.eq(&work.context.guild_id))
                .filter(moderation_day::day.lt(&from))
                .execute(work.connection)
                .await?;
            Ok(())
        })
    }

    /// Deletes what a server's cleanup rule allows until enough room is free.
    ///
    /// # Returns
    ///
    /// How much is still used.
    pub async fn clean_detection(
        &self,
        settings: &Arc<GuildSettings>,
        plan: CleanupPlan,
    ) -> Result<i64, Failure> {
        let mut used = self.detection_usage(settings).await?;
        let mut cutoffs = vec![plan.created_before];
        if plan.created_before.is_some() && plan.takes_newer {
            cutoffs.push(None);
        }

        for cutoff in cutoffs {
            for step in STEPS {
                while used > plan.target {
                    let (count, left) = change_cases!(self, settings, |work| {
                        let count = clean_step(work, step, cutoff).await?;
                        Ok((count, work.used_bytes))
                    })?;
                    if count == 0 {
                        break;
                    }
                    used = left;
                }
            }
        }

        Ok(used)
    }
}

/// Joins lists of servers, each once.
pub fn distinct(lists: impl IntoIterator<Item = Vec<String>>) -> HashSet<String> {
    lists.into_iter().flatten().collect()
}
