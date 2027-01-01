//! Pages that only show what's saved: members, the audit log, evidence, statistics, the error log
//! and custom commands' runs.

use std::{
    collections::{BTreeSet, HashMap},
    sync::LazyLock,
};

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use diesel::{
    BoolExpressionMethods, ExpressionMethods, JoinOnDsl, QueryDsl, QueryableByName,
    SelectableHelper, sql_query,
    sql_types::{BigInt, Double, Nullable, Text, Timestamptz},
};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::{SignedDuration, Timestamp};
use regex_automata::meta::Regex;
use repaint_config::tiers::Limit;
use repaint_database::tables::{
    AuditActorType, AuditKind, CustomCommandRunStatus, DetectionCaseStatus, InfractionAction,
    MessageReportAutoReason, MessageReportAutoReasonType, ModerationSource, ModerationSourceType,
    SignalSource, audit_entry, bot_error, custom_command_run, detection_case,
    detection_case_signal, detection_flow_day, detection_name, detection_signal, infraction,
    infraction_evidence, moderator_note,
};
use repaint_text::{length, trim};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    Answered, Context, FULL_NAME_TIME, Lookups, NAME_TIME, Named, Refusal,
    cases::{
        Listing, Search, Sort, Target, View, describe_mark, known, last_page, read_time,
        surface_name,
    },
    describe_person, ensure, read, read_id, rejected,
    settings::milliseconds,
};
use crate::lib::{
    audit_log::Action,
    handling::{Failure, Place, find_command},
    infractions::Evidence,
    utils::{ChannelId, UserId, created_at},
    variables::iso,
};

const DAY: SignedDuration = SignedDuration::from_hours(24);

/// Makes a page's rows, once it's known who's in them.
type Describe = Box<dyn FnOnce(&Lookups) -> Value + Send>;

fn read_page(page: i64) -> Result<i64, Refusal> {
    ensure((1..=100_000).contains(&page), "page")?;
    Ok(page)
}

// Members.

const MEMBER_PAGE_SIZE: i64 = 20;
const SEARCH_RESULTS: usize = 10;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Section {
    Cases,
    Signals,
    Infractions,
    Notes,
    Names,
    Links,
}

/// A signal in a list of what was found lately.
#[derive(Clone, diesel::Queryable, diesel::Selectable, QueryableByName)]
#[diesel(table_name = detection_signal)]
pub(super) struct FoundSignal {
    id: i32,
    source: SignalSource,
    plugin_app_id: Option<String>,
    kind: String,
    confidence: f64,
    fallback: bool,
    member_id: Option<String>,
    channel_id: Option<String>,
    created_at: Timestamp,
}

/// Signals with all that's needed to show them.
pub(super) struct FoundSignals {
    signals: Vec<FoundSignal>,
    labels: HashMap<String, String>,
    /// The case each is in. An open one goes before a closed one, and then the newest.
    cases: HashMap<i32, (i32, DetectionCaseStatus)>,
}

impl FoundSignals {
    pub(super) fn people(&self) -> impl Iterator<Item = String> {
        let signals = self.signals.iter();
        signals.filter_map(|signal| signal.member_id.clone())
    }

    pub(super) fn describe(&self, lookups: &Lookups) -> Value {
        let signals = self.signals.iter().map(|signal| {
            let case = self.cases.get(&signal.id);
            json!({
                "id": signal.id,
                "at": signal.created_at.as_millisecond(),
                "label": self.labels.get(&signal.kind).unwrap_or(&signal.kind),
                "mark": describe_mark(&(signal.source, signal.plugin_app_id.clone())),
                "confidence": signal.confidence,
                "isFallback": signal.fallback,
                "member": lookups.someone(signal.member_id.as_deref()),
                "channel": signal.channel_id.as_ref().map(|id| lookups.channel(id)),
                "case": case.map(|(id, status)| json!({ "id": id, "status": status.name() })),
            })
        });

        signals.collect()
    }
}

impl Context {
    pub(super) async fn find_signals(
        &self,
        signals: Vec<FoundSignal>,
    ) -> Result<FoundSignals, Failure> {
        let kinds: BTreeSet<&str> = signals.iter().map(|signal| signal.kind.as_str()).collect();
        let labels = self.kind_names(kinds).await?;
        let ids = signals.iter().map(|signal| signal.id);

        let mut connection = self.app.database.get().await?;
        let on_link = detection_case::guild_id
            .eq(detection_case_signal::guild_id)
            .and(detection_case::id.eq(detection_case_signal::case_id));
        let links: Vec<(i32, i32, DetectionCaseStatus)> = detection_case_signal::table
            .inner_join(detection_case::table.on(on_link))
            .filter(detection_case_signal::guild_id.eq(self.guild.id.to_string()))
            .filter(detection_case_signal::signal_id.eq_any(ids))
            .order((
                detection_case::status.eq(DetectionCaseStatus::Open),
                detection_case::opened_at,
            ))
            .select((
                detection_case_signal::signal_id,
                detection_case::id,
                detection_case::status,
            ))
            .load(&mut connection)
            .await?;

        // Each later one replaces what came before.
        let cases = links
            .into_iter()
            .map(|(signal, id, status)| (signal, (id, status)));

        Ok(FoundSignals {
            signals,
            labels,
            cases: cases.collect(),
        })
    }

    pub(super) async fn search_members(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            search: String,
        }
        let Input { search } = read(input)?;
        let search = trim(&search);
        ensure((1..=64).contains(&length(search)), "search")?;
        let app = &self.app;
        let guild_id = self.guild.id;
        if let Some(Target::Member(id)) = Target::read(search) {
            let id = id.to_string();
            let named = app
                .name_people(guild_id, [id.clone()], FULL_NAME_TIME)
                .await;

            // Nobody whom Discord doesn't know is offered.
            let person = named
                .get(&id)
                .and_then(Option::as_ref)
                .map(|named| describe_person(&id, Some(named)));

            return Ok(person.into_iter().collect());
        }

        let found = app
            .discord
            .search_members(guild_id, search, SEARCH_RESULTS)
            .await?
            .into_iter();
        let people = found
            .map(|member| describe_person(&member.id().to_string(), Some(&Named::member(&member))));

        Ok(people.collect())
    }

    pub(super) async fn member(&self, id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            section: Section,
            page: i64,
        }
        #[derive(QueryableByName)]
        struct Counts {
            #[diesel(sql_type = BigInt)]
            cases: i64,
            #[diesel(sql_type = BigInt)]
            open_cases: i64,
            #[diesel(sql_type = BigInt)]
            signals: i64,
            #[diesel(sql_type = BigInt)]
            infractions: i64,
            #[diesel(sql_type = BigInt)]
            notes: i64,
            #[diesel(sql_type = BigInt)]
            names: i64,
        }
        ensure((17..=20).contains(&id.len()), "memberId")?;
        let member_id: UserId = read_id(id, "memberId")?;
        let Input { section, page } = read(input)?;
        read_page(page)?;
        let app = &self.app;
        let settings = &self.settings;

        let guild_id = self.guild.id;
        let viewer = self.fresh_viewer().await?;
        let may_use = async |name| match find_command(name) {
            Some(command) => app.may_use(settings, &viewer, command).await,
            None => Ok(false),
        };
        let sees_infractions = may_use("inspect-infraction").await?;
        let sees_notes = may_use("note").await?;
        let sees_names = app.age_confirmation(self.actor).await?.is_some();
        let member = match app.discord.member(guild_id, member_id).await {
            Ok(member) => member,
            Err(error) => {
                let operation = "Could not read a member for their page.";
                app.report(&error.into(), operation, Place::server(guild_id));
                None
            }
        };

        let links = app.account_links(guild_id, member_id).await?;

        let mut connection = app.database.get().await?;
        let counts: Counts = sql_query(
            r#"SELECT
                (SELECT count(*) FROM "DetectionCase"
                    WHERE guild_id = $1 AND member_id = $2) AS cases,
                (SELECT count(*) FROM "DetectionCase"
                    WHERE guild_id = $1 AND member_id = $2 AND status = 'Open') AS open_cases,
                (SELECT count(*) FROM "DetectionSignal"
                    WHERE guild_id = $1 AND member_id = $2) AS signals,
                (SELECT count(*) FROM "Infraction"
                    WHERE guild_id = $1 AND target_id = $2) AS infractions,
                (SELECT count(*) FROM "ModeratorNote"
                    WHERE guild_id = $1 AND target_id = $2) AS notes,
                (SELECT count(*) FROM "DetectionName"
                    WHERE guild_id = $1 AND member_id = $2) AS names"#,
        )
        .bind::<Text, _>(guild_id.to_string())
        .bind::<Text, _>(id)
        .get_result(&mut connection)
        .await?;
        drop(connection);

        let hidden = |why: &str| json!({ "section": "hidden", "why": why });
        let (rows, why) = match section {
            Section::Infractions if !sees_infractions => (None, "infractions"),
            Section::Notes if !sees_notes => (None, "notes"),
            Section::Names if !sees_names => (None, "unconfirmed"),
            Section::Cases => (Some(self.member_cases(member_id, page).await?), "cases"),
            Section::Signals => (Some(self.member_signals(id, page).await?), "signals"),
            Section::Infractions => {
                let rows = self.member_infractions(id, page).await?;
                (Some(rows), "infractions")
            }
            Section::Notes => (Some(self.member_notes(id, page).await?), "notes"),
            Section::Names => (Some(self.member_names(id, page).await?), "names"),
            Section::Links => (None, "links"),
        };

        let (mut people, describe) = match rows {
            Some((people, describe)) => (people, Some(describe)),
            None => (Vec::new(), None),
        };
        people.push(id.to_owned());
        let others = links.iter().filter_map(|link| link.other(member_id));
        people.extend(others.map(|id| id.to_string()));
        let channels = links.iter().map(|link| link.channel_id.clone());
        let lookups = self.lookups(viewer, people, channels, NAME_TIME).await;
        let links: Vec<Value> = self
            .describe_links(&lookups, &links, member_id)
            .await
            .as_array()
            .cloned()
            .unwrap_or_default();

        let content = match describe {
            Some(describe) => json!({ "section": why, "items": describe(&lookups) }),
            None if section == Section::Links => {
                let skipped = (page - 1) * MEMBER_PAGE_SIZE;
                let items: Vec<_> = links
                    .iter()
                    .skip(skipped as usize)
                    .take(MEMBER_PAGE_SIZE as usize)
                    .collect();
                json!({ "section": "links", "items": items })
            }
            None => hidden(why),
        };

        let joined_at = member.as_ref().and_then(|member| member.joined_at);

        Ok(json!({
            "person": lookups.person(id),
            "createdAt": created_at(member_id),
            "isMember": member.is_some(),
            "joinedAt": joined_at.map(|at| at.as_micros() / 1_000),
            "openCases": counts.open_cases,
            "counts": {
                "cases": counts.cases,
                "signals": counts.signals,
                "infractions": sees_infractions.then_some(counts.infractions),
                "notes": sees_notes.then_some(counts.notes),
                "names": sees_names.then_some(counts.names),
                "links": links.len(),
            },
            "content": content,
            "page": page,
            "pageSize": MEMBER_PAGE_SIZE,
        }))
    }

    async fn member_cases(
        &self,
        id: UserId,
        page: i64,
    ) -> Result<(Vec<String>, Describe), Refusal> {
        let search = Search::new(View::History, Sort::Newest, page).about(id);
        let Listing { entries, .. } = self.list(search).await?;
        let people = entries.iter().flat_map(|entry| entry.people()).collect();
        let describe = move |lookups: &Lookups| {
            let entries = entries.iter();
            entries.map(|entry| entry.describe(lookups)).collect()
        };
        Ok((people, Box::new(describe)))
    }

    async fn member_signals(
        &self,
        id: &str,
        page: i64,
    ) -> Result<(Vec<String>, Describe), Failure> {
        let mut connection = self.app.database.get().await?;
        let signals: Vec<FoundSignal> = detection_signal::table
            .filter(detection_signal::guild_id.eq(self.guild.id.to_string()))
            .filter(detection_signal::member_id.eq(id))
            .order((
                detection_signal::created_at.desc(),
                detection_signal::id.desc(),
            ))
            .limit(MEMBER_PAGE_SIZE)
            .offset((page - 1) * MEMBER_PAGE_SIZE)
            .select(FoundSignal::as_select())
            .load(&mut connection)
            .await?;
        drop(connection);

        let found = self.find_signals(signals).await?;
        let people = found.people().collect();

        Ok((people, Box::new(move |lookups| found.describe(lookups))))
    }

    async fn member_infractions(
        &self,
        id: &str,
        page: i64,
    ) -> Result<(Vec<String>, Describe), Failure> {
        type Row = (
            i32,
            InfractionAction,
            Option<String>,
            String,
            Timestamp,
            Option<Timestamp>,
        );
        let guild_id = self.guild.id.to_string();

        let mut connection = self.app.database.get().await?;
        let rows: Vec<Row> = infraction::table
            .filter(infraction::guild_id.eq(&guild_id))
            .filter(infraction::target_id.eq(id))
            .order((infraction::created_at.desc(), infraction::id.desc()))
            .limit(MEMBER_PAGE_SIZE)
            .offset((page - 1) * MEMBER_PAGE_SIZE)
            .select((
                infraction::id,
                infraction::action,
                infraction::reason,
                infraction::executor_id,
                infraction::created_at,
                infraction::expires_at,
            ))
            .load(&mut connection)
            .await?;

        let evidence: Vec<Evidence> = infraction_evidence::table
            .filter(infraction_evidence::guild_id.eq(&guild_id))
            .filter(infraction_evidence::infraction_id.eq_any(rows.iter().map(|row| row.0)))
            .order((infraction_evidence::created_at, infraction_evidence::id))
            .load(&mut connection)
            .await?;

        let mut people: Vec<String> = rows.iter().map(|row| row.3.clone()).collect();
        people.extend(evidence.iter().map(|item| item.author_id.to_string()));
        let describe = move |lookups: &Lookups| {
            let rows = rows.iter().map(|(id, action, reason, by, at, expires_at)| {
                let own = evidence.iter().filter(|item| item.infraction_id == *id);
                json!({
                    "id": id,
                    "action": action.name(),
                    "reason": reason,
                    "by": lookups.person(by),
                    "at": at.as_millisecond(),
                    "expiresAt": milliseconds(*expires_at),
                    "evidence": own.map(|item| describe_evidence(lookups, item)).collect::<Value>(),
                })
            });

            rows.collect()
        };

        Ok((people, Box::new(describe)))
    }

    async fn member_notes(&self, id: &str, page: i64) -> Result<(Vec<String>, Describe), Failure> {
        let mut connection = self.app.database.get().await?;
        let rows: Vec<(i32, String, String, Timestamp, Option<Timestamp>)> = moderator_note::table
            .filter(moderator_note::guild_id.eq(self.guild.id.to_string()))
            .filter(moderator_note::target_id.eq(id))
            .order((moderator_note::created_at.desc(), moderator_note::id.desc()))
            .limit(MEMBER_PAGE_SIZE)
            .offset((page - 1) * MEMBER_PAGE_SIZE)
            .select((
                moderator_note::id,
                moderator_note::content,
                moderator_note::author_id,
                moderator_note::created_at,
                moderator_note::updated_at,
            ))
            .load(&mut connection)
            .await?;

        let people = rows.iter().map(|row| row.2.clone()).collect();
        let describe = move |lookups: &Lookups| {
            let rows = rows.iter().map(|(id, content, by, at, edited_at)| {
                json!({
                    "id": id,
                    "content": content,
                    "by": lookups.person(by),
                    "at": at.as_millisecond(),
                    "editedAt": milliseconds(*edited_at),
                })
            });

            rows.collect()
        };

        Ok((people, Box::new(describe)))
    }

    async fn member_names(&self, id: &str, page: i64) -> Result<(Vec<String>, Describe), Failure> {
        let mut connection = self.app.database.get().await?;
        let rows: Vec<(i32, String, String, Timestamp)> = detection_name::table
            .filter(detection_name::guild_id.eq(self.guild.id.to_string()))
            .filter(detection_name::member_id.eq(id))
            .order((
                detection_name::first_seen_at.desc(),
                detection_name::id.desc(),
            ))
            .limit(MEMBER_PAGE_SIZE)
            .offset((page - 1) * MEMBER_PAGE_SIZE)
            .select((
                detection_name::id,
                detection_name::surface,
                detection_name::value,
                detection_name::first_seen_at,
            ))
            .load(&mut connection)
            .await?;

        let describe = move |_: &Lookups| {
            let rows = rows.iter().map(|(id, surface, value, at)| {
                let name = surface_name(surface).unwrap_or(surface);
                json!({
                    "id": id,
                    "surface": name[..1].to_uppercase() + &name[1..],
                    "value": value,
                    "firstSeenAt": at.as_millisecond(),
                })
            });

            rows.collect()
        };

        Ok((Vec::new(), Box::new(describe)))
    }
}

// The audit log.

const AUDIT_PAGE_SIZE: i64 = 50;
const MAX_EXPORTED: i64 = 10_000;

/// The most bytes an export takes as it's sent.
const MAX_EXPORT_BYTES: usize = 6 * 1_024 * 1_024;

const COLUMNS: [&str; 15] = [
    "Time (UTC)",
    "Type",
    "Action",
    "By",
    "By ID",
    "Name of what acted",
    "Member ID",
    "Channel ID",
    "Channel",
    "Record",
    "Record ID",
    "Count",
    "Until (UTC)",
    "Reason",
    "Note",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuditFilter {
    kind: Option<String>,
    actor_type: Option<String>,
    moderator_id: Option<UserId>,
    member_id: Option<UserId>,
    from: Option<i64>,
    before: Option<i64>,
}

#[derive(Clone, diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = audit_entry)]
pub(super) struct AuditRow {
    id: i32,
    at: Timestamp,
    kind: AuditKind,
    action: String,
    actor_type: AuditActorType,
    actor_id: Option<String>,
    actor_name: Option<String>,
    target_id: Option<String>,
    channel_id: Option<String>,
    reference_type: Option<String>,
    reference_id: Option<i32>,
    reason: Option<String>,
    count: Option<i32>,
    until: Option<Timestamp>,
    note: Option<String>,
}

impl AuditRow {
    fn moderator(&self) -> Option<&str> {
        let is_moderator = self.actor_type == AuditActorType::Moderator;
        self.actor_id.as_deref().filter(|_| is_moderator)
    }

    pub(super) fn people(&self) -> impl Iterator<Item = String> {
        let people = [self.moderator(), self.target_id.as_deref()];
        people.into_iter().flatten().map(str::to_owned)
    }

    /// Describes it, unless it's about something this version doesn't know.
    pub(super) fn describe(&self, lookups: &Lookups) -> Option<Value> {
        Action::from_key(&self.action)?;
        let known = ["infraction", "case", "report", "ban_request"];
        let kind = self.reference_type.as_deref();
        let kind = kind.filter(|kind| known.contains(kind));
        let reference = kind.zip(self.reference_id);

        Some(json!({
            "id": self.id,
            "at": self.at.as_millisecond(),
            "kind": self.kind.name(),
            "action": self.action,
            "actor": {
                "type": self.actor_type.name(),
                "person": lookups.someone(self.moderator()),
                "name": self.actor_name,
            },
            "target": lookups.someone(self.target_id.as_deref()),
            "channel": self.channel_id.as_ref().map(|id| lookups.channel(id)),
            "reference": reference.map(|(kind, id)| json!({ "type": kind, "id": id })),
            "reason": self.reason,
            "count": self.count,
            "until": milliseconds(self.until),
            "note": self.note,
        }))
    }

    fn cells(&self, channel: Option<String>) -> [Option<String>; 15] {
        let kind = match self.kind {
            AuditKind::Punishment => "Punishments",
            AuditKind::Deletion => "Deleted messages",
            AuditKind::Review => "Reviews",
            AuditKind::Lock => "Locks",
            AuditKind::Change => "Changes",
        };

        let actor = match self.actor_type {
            AuditActorType::Moderator => "A moderator",
            AuditActorType::Flow => "An AI Auto Moderation flow",
            AuditActorType::Automod => "Automod",
            AuditActorType::Threshold => "A punishment threshold",
            AuditActorType::JoinProtection => "Join protection",
            AuditActorType::Repaint => "Repaint",
        };

        let action = Action::from_key(&self.action).map_or(&*self.action, |action| action.label());

        [
            Some(iso(self.at)),
            Some(kind.to_owned()),
            Some(action.to_owned()),
            Some(actor.to_owned()),
            self.actor_id.clone(),
            self.actor_name.clone(),
            self.target_id.clone(),
            self.channel_id.clone(),
            channel,
            self.reference_type.clone(),
            self.reference_id.map(|id| id.to_string()),
            self.count.map(|count| count.to_string()),
            self.until.map(iso),
            self.reason.clone(),
            self.note.clone(),
        ]
    }
}

#[expect(clippy::expect_used, reason = "the pattern is written here")]
static FORMULA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\s*[=+\-@＝＋－＠]|[\t\r\n])").expect("the pattern is fine"));

/// Writes a cell, so that a spreadsheet doesn't run it as a formula.
fn csv_cell(text: &str) -> String {
    let mark = if FORMULA.is_match(text) { "'" } else { "" };
    format!("\"{mark}{}\"", text.replace('"', "\"\""))
}

fn csv_line(cells: [Option<String>; 15]) -> String {
    let cells = cells.map(|cell| csv_cell(&cell.unwrap_or_default()));
    cells.join(",") + "\r\n"
}

impl Context {
    fn audit_since(&self) -> Timestamp {
        let days = self.settings.limit(Limit::AuditLogRetentionDays);
        Timestamp::now() - SignedDuration::from_hours(days * 24)
    }

    /// Gets a page of the audit log, newest first, with how many entries match and the page's
    /// number.
    async fn audit_rows(
        &self,
        filter: &AuditFilter,
        page: i64,
        size: i64,
    ) -> Result<(Vec<AuditRow>, i64, i64), Refusal> {
        let kind = known(AuditKind::ALL, AuditKind::name, &filter.kind, "kind")?;
        let actors = AuditActorType::ALL;
        let actor = known(
            actors,
            AuditActorType::name,
            &filter.actor_type,
            "actorType",
        )?;

        let since = self.audit_since();
        let since = read_time(filter.from, "from")?.map_or(since, |from| from.max(since));
        let before = read_time(filter.before, "before")?;
        let guild_id = self.guild.id.to_string();
        let matching = || {
            let mut matching = audit_entry::table
                .filter(audit_entry::guild_id.eq(guild_id.clone()))
                .filter(audit_entry::at.ge(since))
                .into_boxed();
            if let Some(kind) = kind {
                matching = matching.filter(audit_entry::kind.eq(kind));
            }

            if let Some(actor) = actor {
                matching = matching.filter(audit_entry::actor_type.eq(actor));
            }

            if let Some(id) = filter.moderator_id {
                matching = matching
                    .filter(audit_entry::actor_type.eq(AuditActorType::Moderator))
                    .filter(audit_entry::actor_id.eq(id.to_string()));
            }

            if let Some(id) = filter.member_id {
                matching = matching.filter(audit_entry::target_id.eq(id.to_string()));
            }

            if let Some(before) = before {
                matching = matching.filter(audit_entry::at.lt(before));
            }

            matching
        };

        let mut connection = self.app.database.get().await?;
        let total = matching().count().get_result(&mut connection).await?;
        let page = page.min(last_page(total, size));
        let rows = matching()
            .order((audit_entry::at.desc(), audit_entry::id.desc()))
            .limit(size)
            .offset((page - 1) * size)
            .select(AuditRow::as_select())
            .load(&mut connection)
            .await?;

        Ok((rows, total, page))
    }

    /// Gets the newest things that no moderator did.
    pub(super) async fn automatic_actions(&self, limit: i64) -> Result<Vec<AuditRow>, Failure> {
        let mut connection = self.app.database.get().await?;
        let rows = audit_entry::table
            .filter(audit_entry::guild_id.eq(self.guild.id.to_string()))
            .filter(audit_entry::at.ge(self.audit_since()))
            .filter(audit_entry::actor_type.ne(AuditActorType::Moderator))
            .order((audit_entry::at.desc(), audit_entry::id.desc()))
            .limit(limit)
            .select(AuditRow::as_select())
            .load(&mut connection)
            .await?;

        Ok(rows)
    }

    pub(super) async fn audit_log(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            filter: AuditFilter,
            page: i64,
        }
        let Input { filter, page } = read(input)?;
        let page = read_page(page)?;
        let (rows, total, page) = self.audit_rows(&filter, page, AUDIT_PAGE_SIZE).await?;
        let people = rows.iter().flat_map(AuditRow::people);
        let lookups = self
            .lookups(self.viewer().await?, people, [], NAME_TIME)
            .await;
        let entries = rows.iter().filter_map(|row| row.describe(&lookups));

        Ok(json!({
            "entries": entries.collect::<Value>(),
            "total": total,
            "page": page,
            "pageSize": AUDIT_PAGE_SIZE,
            "retentionDays": self.settings.limit(Limit::AuditLogRetentionDays),
        }))
    }

    pub(super) async fn export_audit_log(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            filter: AuditFilter,
        }
        let Input { filter } = read(input)?;
        let viewer = self.fresh_viewer().await?;
        let (rows, total, _) = self.audit_rows(&filter, 1, MAX_EXPORTED).await?;

        // The mark lets a spreadsheet read the file as UTF-8.
        let mut csv = format!(
            "\u{feff}{}",
            csv_line(COLUMNS.map(|name| Some(name.to_owned())))
        );
        let mut bytes = 0;
        let mut count = 0;
        for row in &rows {
            let channel_id = row.channel_id.as_ref().and_then(|id| id.parse().ok());
            let channel = channel_id.and_then(|id: ChannelId| {
                self.app.visible_channel_name(self.guild.id, id, &viewer)
            });
            let line = csv_line(row.cells(channel));

            // As it's sent, where quotes and line breaks take more room.
            bytes += json!(line.trim_end_matches("\r\n")).to_string().len();
            if bytes > MAX_EXPORT_BYTES {
                break;
            }

            csv += &line;
            count += 1;
        }

        Ok(json!({ "csv": csv, "count": count, "total": total }))
    }
}

// Evidence.

const EVIDENCE_PAGE_SIZE: i64 = 50;

fn describe_evidence(lookups: &Lookups, item: &Evidence) -> Value {
    json!({
        "id": item.id,
        "kind": item.kind.name(),
        "content": item.content,
        "files": item.attachment_ids.as_ref().map_or(0, Vec::len),
        "by": lookups.person(item.author_id),
        "at": item.created_at.as_millisecond(),
    })
}

impl Context {
    pub(super) async fn evidence(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Filter {
            target_id: Option<UserId>,
            author_id: Option<UserId>,
            infraction_id: Option<i32>,
        }
        #[derive(Deserialize)]
        struct Input {
            filter: Filter,
            page: i64,
        }
        let Input { filter, page } = read(input)?;
        let page = read_page(page)?;
        let matching = || {
            let on_infraction = infraction::guild_id
                .eq(infraction_evidence::guild_id)
                .and(infraction::id.eq(infraction_evidence::infraction_id));
            let mut matching = infraction_evidence::table
                .inner_join(infraction::table.on(on_infraction))
                .filter(infraction_evidence::guild_id.eq(self.guild.id.to_string()))
                .into_boxed();
            if let Some(id) = filter.target_id {
                matching = matching.filter(infraction::target_id.eq(id.to_string()));
            }

            if let Some(id) = filter.author_id {
                matching = matching.filter(infraction_evidence::author_id.eq(id.to_string()));
            }

            if let Some(id) = filter.infraction_id {
                matching = matching.filter(infraction_evidence::infraction_id.eq(id));
            }

            matching
        };

        let mut connection = self.app.database.get().await?;
        let total: i64 = matching().count().get_result(&mut connection).await?;
        let page = page.min(last_page(total, EVIDENCE_PAGE_SIZE));
        let rows: Vec<(Evidence, InfractionAction, String)> = matching()
            .order((
                infraction_evidence::created_at.desc(),
                infraction_evidence::id.desc(),
            ))
            .limit(EVIDENCE_PAGE_SIZE)
            .offset((page - 1) * EVIDENCE_PAGE_SIZE)
            .select((
                infraction_evidence::all_columns,
                infraction::action,
                infraction::target_id,
            ))
            .load(&mut connection)
            .await?;
        drop(connection);

        let viewer = self.viewer().await?;
        let can_manage = self.app.can_manage_evidence(&self.settings, &viewer);
        let people = rows
            .iter()
            .flat_map(|(item, _, target)| [item.author_id.to_string(), target.clone()]);
        let lookups = self.lookups(viewer, people, [], NAME_TIME).await;
        let entries = rows.iter().map(|(item, action, target)| {
            let mut entry = describe_evidence(&lookups, item);
            entry["infraction"] = json!({
                "id": item.infraction_id,
                "action": action.name(),
                "target": lookups.person(target),
            });
            entry
        });

        Ok(json!({
            "entries": entries.collect::<Value>(),
            "total": total,
            "page": page,
            "pageSize": EVIDENCE_PAGE_SIZE,
            "canManage": can_manage,
        }))
    }

    pub(super) async fn delete_evidence(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            ids: Vec<i32>,
        }
        let Input { ids } = read(input)?;
        ensure(
            (1..=100).contains(&ids.len()) && ids.iter().all(|id| *id > 0),
            "ids",
        )?;
        let viewer = self.viewer().await?;
        if !self.app.can_manage_evidence(&self.settings, &viewer) {
            return rejected("You aren't allowed to delete evidence in this server.");
        }

        let deleted = self
            .app
            .delete_evidence(&self.settings, &ids, Some(&viewer));

        Ok(json!({ "deleted": deleted.await?.len() }))
    }
}

// Statistics.

/// The most people a list of who reported or was reported ranks, and the most moderators.
const RANKED_PEOPLE: i64 = 10;
const MAX_MODERATORS: usize = 100;

const OUTCOMES: [&str; 4] = ["upheld", "notUpheld", "byItself", "waiting"];

/// The days that statistics cover.
struct Period {
    since: Timestamp,
    days: Vec<String>,
}

impl Period {
    fn new(now: Timestamp, days: i64) -> Self {
        let day = DAY.as_millis() as i64;
        let today = now.as_millisecond().div_euclid(day) * day;
        let today = Timestamp::from_millisecond(today).unwrap_or(now);
        let since = today - DAY * (days as i32 - 1);
        let days = (0..days as i32).map(|index| {
            let day = since + DAY * index;
            day.strftime("%Y-%m-%d").to_string()
        });

        Self {
            since,
            days: days.collect(),
        }
    }
}

/// How many were decided in one way on a day.
#[derive(QueryableByName)]
struct Outcome {
    #[diesel(sql_type = Text)]
    day: String,
    #[diesel(sql_type = Text)]
    outcome: String,
    #[diesel(sql_type = BigInt)]
    count: i64,
}

/// Records that members make and moderators decide about.
struct Decided {
    table: &'static str,
    /// The columns for who made one, and when.
    made_at: &'static str,
    upheld: &'static str,
    not_upheld: &'static str,
}

const REPORTS: Decided = Decided {
    table: "MessageReport",
    made_at: "reported_at",
    upheld: "Resolved",
    not_upheld: "Disregarded",
};
const REQUESTS: Decided = Decided {
    table: "BanRequest",
    made_at: "requested_at",
    upheld: "Accepted",
    not_upheld: "Denied",
};

/// Adds up a period's outcomes, by day and in total.
fn count_outcomes(period: &Period, rows: &[Outcome], median: Option<f64>) -> Value {
    let none = || OUTCOMES.map(|outcome| (outcome, 0)).into_iter().collect();
    let mut total: HashMap<&str, i64> = none();
    let mut days: HashMap<&str, HashMap<&str, i64>> = HashMap::new();
    for day in &period.days {
        days.insert(day, none());
    }

    for row in rows {
        let Some(day) = days.get_mut(row.day.as_str()) else {
            continue;
        };
        for counts in [day, &mut total] {
            if let Some(count) = counts.get_mut(row.outcome.as_str()) {
                *count += row.count;
            }
        }
    }

    let days: Value = period
        .days
        .iter()
        .map(|day| {
            let mut counts = json!(days.get(day.as_str()));
            counts["day"] = day.as_str().into();
            counts
        })
        .collect();

    let mut figures = json!(total);
    figures["total"] = total.values().sum::<i64>().into();
    figures["medianReviewMs"] = json!(median);
    figures["days"] = days;

    figures
}

impl Decided {
    async fn figures(
        &self,
        connection: &mut AsyncPgConnection,
        guild_id: &str,
        period: &Period,
    ) -> diesel::QueryResult<Value> {
        #[derive(QueryableByName)]
        struct Median {
            #[diesel(sql_type = Nullable<Double>)]
            median: Option<f64>,
        }
        let Self {
            table,
            made_at,
            upheld,
            not_upheld,
        } = self;

        let rows: Vec<Outcome> = sql_query(format!(
            r#"SELECT to_char({made_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                CASE status WHEN '{upheld}' THEN 'upheld' WHEN '{not_upheld}' THEN 'notUpheld'
                    WHEN 'Pending' THEN 'waiting' ELSE 'byItself' END AS outcome,
                count(*) AS count
            FROM "{table}" WHERE guild_id = $1 AND {made_at} >= $2 GROUP BY 1, 2"#
        ))
        .bind::<Text, _>(guild_id)
        .bind::<Timestamptz, _>(period.since)
        .load(connection)
        .await?;

        let median: Median = sql_query(format!(
            r#"SELECT percentile_cont(0.5) WITHIN GROUP (
                    ORDER BY extract(epoch FROM resolved_at - {made_at})::double precision
                ) * 1000 AS median
            FROM "{table}" WHERE guild_id = $1 AND {made_at} >= $2
                AND status IN ('{upheld}', '{not_upheld}')"#
        ))
        .bind::<Text, _>(guild_id)
        .bind::<Timestamptz, _>(period.since)
        .get_result(connection)
        .await?;

        Ok(count_outcomes(period, &rows, median.median))
    }
}

/// How many reports someone made or got.
#[derive(QueryableByName)]
struct Ranked {
    #[diesel(sql_type = Text)]
    user_id: String,
    #[diesel(sql_type = BigInt)]
    reports: i64,
    #[diesel(sql_type = BigInt)]
    upheld: i64,
    #[diesel(sql_type = BigInt)]
    not_upheld: i64,
}

async fn rank_people(
    connection: &mut AsyncPgConnection,
    person: &str,
    guild_id: &str,
    period: &Period,
) -> diesel::QueryResult<Vec<Ranked>> {
    sql_query(format!(
        r#"SELECT user_id, count(*) AS reports,
            count(*) FILTER (WHERE status = 'Resolved') AS upheld,
            count(*) FILTER (WHERE status = 'Disregarded') AS not_upheld
        FROM (SELECT {person} AS user_id, status FROM "MessageReport"
            WHERE guild_id = $1 AND reported_at >= $2) made
        GROUP BY user_id ORDER BY count(*) DESC, user_id LIMIT {RANKED_PEOPLE}"#
    ))
    .bind::<Text, _>(guild_id)
    .bind::<Timestamptz, _>(period.since)
    .load(connection)
    .await
}

#[derive(QueryableByName)]
struct Automatic {
    #[diesel(sql_type = Nullable<MessageReportAutoReasonType>)]
    auto_reason: Option<MessageReportAutoReason>,
    #[diesel(sql_type = BigInt)]
    count: i64,
}

#[derive(QueryableByName)]
struct KindFigures {
    #[diesel(sql_type = Text)]
    kind: String,
    #[diesel(sql_type = BigInt)]
    confirmed: i64,
    #[diesel(sql_type = BigInt)]
    false_positive: i64,
}

#[derive(QueryableByName)]
struct Moderated {
    #[diesel(sql_type = Text)]
    moderator_id: String,
    #[diesel(sql_type = ModerationSourceType)]
    source: ModerationSource,
    #[diesel(sql_type = Text)]
    action: String,
    #[diesel(sql_type = BigInt)]
    count: i64,
}

/// What one moderator, or Repaint itself, did.
#[derive(Default)]
struct Moderation {
    counts: Map<String, Value>,
    total: i64,
}

/// The columns of a flow's day that are shown by their name, and those by how soon a moderator
/// decided.
type FlowDay = (String, String, [i32; 6], [i32; 6]);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FlowFigures {
    flow_id: String,
    name: String,
    is_removed: bool,
    opened: i32,
    closed_by_itself: i32,
    confirmed: i32,
    false_positive: i32,
    expired: i32,
    moved: i32,
    reviewed: [i32; 6],
}

async fn flow_days(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    first_day: &str,
) -> diesel::QueryResult<Vec<FlowDay>> {
    use detection_flow_day as row;
    type Counts = (i32, i32, i32, i32, i32, i32);
    let rows: Vec<(String, String, Counts, Counts)> = row::table
        .filter(row::guild_id.eq(guild_id))
        .filter(row::day.ge(first_day))
        .order(row::day)
        .select((
            row::flow_id,
            row::flow_name,
            (
                row::opened,
                row::closed_by_itself,
                row::confirmed,
                row::false_positive,
                row::expired,
                row::moved,
            ),
            (
                row::reviewed_15m,
                row::reviewed_1h,
                row::reviewed_6h,
                row::reviewed_1d,
                row::reviewed_3d,
                row::reviewed_later,
            ),
        ))
        .load(connection)
        .await?;

    let rows = rows.into_iter();

    Ok(rows
        .map(|(id, name, counts, reviewed)| (id, name, counts.into(), reviewed.into()))
        .collect())
}

fn add_up(sum: [i32; 6], more: [i32; 6]) -> [i32; 6] {
    std::array::from_fn(|index| sum[index].saturating_add(more[index]))
}

impl Context {
    pub(super) async fn statistics(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            days: i64,
        }
        let Input { days } = read(input)?;
        ensure([7, 30, 90, 365].contains(&days), "days")?;
        let period = Period::new(Timestamp::now(), days);
        let first_day = &period.days[0];
        let guild_id = &self.guild.id.to_string();
        let detection = &self.settings.data.detection;

        let mut connection = self.app.database.get().await?;

        let mut sums: HashMap<String, (String, [i32; 6], [i32; 6])> = HashMap::new();
        for (id, name, counts, reviewed) in flow_days(&mut connection, guild_id, first_day).await? {
            let sum = sums.entry(id).or_default();
            // The newest day's name wins, as the rows come oldest first.
            *sum = (name, add_up(sum.1, counts), add_up(sum.2, reviewed));
        }

        let mut flows: Vec<FlowFigures> = sums
            .into_iter()
            .map(|(flow_id, (name, counts, reviewed))| {
                let [
                    opened,
                    closed_by_itself,
                    confirmed,
                    false_positive,
                    expired,
                    moved,
                ] = counts;

                let current = detection.flows.iter().find(|flow| flow.id == flow_id);
                FlowFigures {
                    name: current.map_or(name, |flow| flow.name.clone()),
                    is_removed: current.is_none(),
                    flow_id,
                    opened,
                    closed_by_itself,
                    confirmed,
                    false_positive,
                    expired,
                    moved,
                    reviewed,
                }
            })
            .collect();

        flows.sort_by(|first, second| second.opened.cmp(&first.opened));

        let mut kinds: Vec<KindFigures> = sql_query(
            r#"SELECT kind, sum(confirmed)::bigint AS confirmed,
                sum(false_positive)::bigint AS false_positive
            FROM "DetectionKindDay" WHERE guild_id = $1 AND day >= $2 GROUP BY kind"#,
        )
        .bind::<Text, _>(guild_id)
        .bind::<Text, _>(first_day)
        .load(&mut connection)
        .await?;

        kinds.sort_by_key(|kind| -(kind.confirmed + kind.false_positive));

        let mut reports = REPORTS.figures(&mut connection, guild_id, &period).await?;
        let mut automatic: Vec<Automatic> = sql_query(
            r#"SELECT auto_reason, count(*) AS count FROM "MessageReport"
            WHERE guild_id = $1 AND reported_at >= $2
                AND status IN ('AutoResolved', 'AutoDisregarded')
            GROUP BY auto_reason"#,
        )
        .bind::<Text, _>(guild_id)
        .bind::<Timestamptz, _>(period.since)
        .load(&mut connection)
        .await?;

        automatic.sort_by_key(|row| -row.count);

        // Everyone who joined a report made it too.
        let everyone = "unnest(array_prepend(reported_by, additional_reporters))";
        let reporters = rank_people(&mut connection, everyone, guild_id, &period).await?;
        let reported = rank_people(&mut connection, "author_id", guild_id, &period).await?;
        let requests = REQUESTS.figures(&mut connection, guild_id, &period).await?;

        // What each moderator did is for those who can change settings.
        let moderation = if self.admission.access.settings {
            let rows: Vec<Moderated> = sql_query(
                r#"SELECT moderator_id, source, action, sum(count)::bigint AS count
                FROM "ModerationDay" WHERE guild_id = $1 AND day >= $2
                GROUP BY moderator_id, source, action"#,
            )
            .bind::<Text, _>(guild_id)
            .bind::<Text, _>(first_day)
            .load(&mut connection)
            .await?;

            let mut all: HashMap<(String, &str), Moderation> = HashMap::new();
            for row in rows {
                let own = all
                    .entry((row.moderator_id, row.source.name()))
                    .or_default();
                own.counts.insert(row.action, row.count.into());
                own.total += row.count;
            }

            let mut all: Vec<_> = all.into_iter().collect();
            all.sort_by_key(|(_, own)| -own.total);
            all.truncate(MAX_MODERATORS);

            Some(all)
        } else {
            None
        };
        drop(connection);

        let labels = self
            .kind_names(kinds.iter().map(|kind| kind.kind.as_str()).collect())
            .await?;
        let ranked = reporters.iter().chain(&reported);
        let mut people: Vec<String> = ranked.map(|person| person.user_id.clone()).collect();
        let moderators = moderation.iter().flatten().map(|((id, _), _)| id.clone());
        people.extend(moderators.filter(|id| !id.is_empty()));
        let lookups = self
            .lookups(self.viewer().await?, people, [], NAME_TIME)
            .await;

        reports["automatic"] = automatic
            .iter()
            .map(|row| {
                let reason = match row.auto_reason {
                    Some(MessageReportAutoReason::AuthorBanned) => "Its author was banned",
                    Some(MessageReportAutoReason::MessageDeleted) => "Its message was deleted",
                    Some(MessageReportAutoReason::Expired) => "Nobody reviewed it in time",
                    // Reports closed before the reason was kept have none.
                    None => "Not recorded",
                };
                json!({ "reason": reason, "count": row.count })
            })
            .collect();
        let describe = |person: &Ranked| {
            json!({
                "person": lookups.person(&person.user_id),
                "reports": person.reports,
                "upheld": person.upheld,
                "notUpheld": person.not_upheld,
            })
        };

        reports["reporters"] = reporters.iter().map(describe).collect();
        reports["reported"] = reported.iter().map(describe).collect();
        let kinds = kinds.iter().map(|kind| {
            json!({
                "kind": kind.kind,
                "label": labels.get(&kind.kind).unwrap_or(&kind.kind),
                "confirmed": kind.confirmed,
                "falsePositive": kind.false_positive,
            })
        });

        let moderation = moderation.as_ref().map(|all| {
            let all = all.iter().map(|((id, source), own)| {
                let id = Some(id.as_str()).filter(|id| !id.is_empty());
                json!({
                    "person": lookups.someone(id),
                    "source": source,
                    "counts": own.counts,
                })
            });

            all.collect::<Value>()
        });

        Ok(json!({
            "days": days,
            "keptDays": detection.statistics_days,
            "flows": flows,
            "kinds": kinds.collect::<Value>(),
            "reports": reports,
            "banRequests": requests,
            "moderation": moderation,
        }))
    }
}

// The error log.

const ERROR_PAGE_SIZE: usize = 50;

/// Where the next page of errors starts.
#[derive(Deserialize, Serialize)]
struct Cursor {
    at: String,
    id: String,
}

fn is_error_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn read_cursor(text: &str) -> Option<(Timestamp, String)> {
    let bytes = BASE64_URL_SAFE_NO_PAD.decode(text).ok()?;
    let Cursor { at, id } = serde_json::from_slice(&bytes).ok()?;
    let at = at.parse().ok()?;
    is_error_id(&id).then_some((at, id))
}

#[derive(diesel::Queryable, diesel::Selectable)]
#[diesel(table_name = bot_error)]
struct ErrorRow {
    id: String,
    title: String,
    description: String,
    solution: String,
    operation: String,
    code: String,
    channel_id: Option<String>,
    target_id: Option<String>,
    response_key: Option<String>,
    rule_id: Option<String>,
    occurrences: i32,
    first_seen_at: Timestamp,
    last_seen_at: Timestamp,
}

impl Context {
    pub(super) async fn errors(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            cursor: Option<String>,
        }
        let Input { cursor } = read(input)?;
        let cursor = match &cursor {
            None => None,
            Some(text) => {
                ensure(text.len() <= 256, "cursor")?;
                let Some(cursor) = read_cursor(text) else {
                    return rejected("Invalid error history cursor.");
                };
                Some(cursor)
            }
        };

        self.app.errors.flush().await;
        let days = self.settings.limit(Limit::ErrorLogRetentionDays);
        let since = Timestamp::now() - SignedDuration::from_hours(days * 24);
        let mut query = bot_error::table
            .filter(bot_error::guild_id.eq(self.guild.id.to_string()))
            .filter(bot_error::last_seen_at.gt(since))
            .into_boxed();
        if let Some((at, id)) = cursor {
            let is_earlier = bot_error::last_seen_at.lt(at);
            let is_next = bot_error::last_seen_at.eq(at).and(bot_error::id.lt(id));
            query = query.filter(is_earlier.or(is_next));
        }

        let mut connection = self.app.database.get().await?;
        let mut rows: Vec<ErrorRow> = query
            .order((bot_error::last_seen_at.desc(), bot_error::id.desc()))
            .limit(ERROR_PAGE_SIZE as i64 + 1)
            .select(ErrorRow::as_select())
            .load(&mut connection)
            .await?;

        let has_more = rows.len() > ERROR_PAGE_SIZE;
        rows.truncate(ERROR_PAGE_SIZE);
        let next = rows.last().filter(|_| has_more).map(|last| {
            let at = iso(last.last_seen_at);
            let id = last.id.clone();
            BASE64_URL_SAFE_NO_PAD.encode(json!(Cursor { at, id }).to_string())
        });
        let entries = rows.iter().map(|row| {
            json!({
                "id": row.id,
                "title": row.title,
                "description": row.description,
                "solution": row.solution,
                "operation": row.operation,
                "code": row.code,
                "channelId": row.channel_id,
                "targetId": row.target_id,
                "responseKey": row.response_key,
                "ruleId": row.rule_id,
                "occurrences": row.occurrences,
                "firstSeenAt": iso(row.first_seen_at),
                "lastSeenAt": iso(row.last_seen_at),
            })
        });

        Ok(json!({ "entries": entries.collect::<Value>(), "nextCursor": next }))
    }

    pub(super) async fn delete_errors(&self, input: &Value) -> Answered {
        // Leaving the IDs out isn't the same as asking for all to go.
        ensure(input.get("ids").is_some(), "ids")?;
        #[derive(Deserialize)]
        struct Input {
            ids: Option<Vec<String>>,
        }
        let Input { ids } = read(input)?;

        // Saved first, so one that's still waiting can't come back.
        self.app.errors.flush().await;
        let own = bot_error::guild_id.eq(self.guild.id.to_string());
        let mut query = diesel::delete(bot_error::table).filter(own).into_boxed();
        if let Some(ids) = ids {
            let is_fine = (1..=100).contains(&ids.len()) && ids.iter().all(|id| is_error_id(id));
            ensure(is_fine, "ids")?;
            query = query.filter(bot_error::id.eq_any(ids));
        }

        let mut connection = self.app.database.get().await?;
        let deleted = query.execute(&mut connection).await?;

        Ok(json!({ "deleted": deleted }))
    }

    /// Lists a custom command's newest runs.
    pub(super) async fn command_runs(&self, name: &str) -> Answered {
        #[derive(diesel::Queryable, diesel::Selectable)]
        #[diesel(table_name = custom_command_run)]
        struct Run {
            id: i32,
            command_name: String,
            executor_id: String,
            executor_name: Option<String>,
            channel_id: String,
            status: CustomCommandRunStatus,
            message: Option<String>,
            step_path: Option<String>,
            steps_run: i32,
            duration_ms: i32,
            created_at: Timestamp,
        }
        let is_name = |byte: u8| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-');
        let is_fine = (1..=32).contains(&name.len()) && name.bytes().all(is_name);
        ensure(is_fine, "commandName")?;

        let mut connection = self.app.database.get().await?;
        let runs: Vec<Run> = custom_command_run::table
            .filter(custom_command_run::guild_id.eq(self.guild.id.to_string()))
            .filter(custom_command_run::command_name.eq(name))
            .order((
                custom_command_run::created_at.desc(),
                custom_command_run::id.desc(),
            ))
            .limit(25)
            .select(Run::as_select())
            .load(&mut connection)
            .await?;

        let runs = runs.iter().map(|run| {
            json!({
                "id": run.id,
                "commandName": run.command_name,
                "executorId": run.executor_id,
                "executorName": run.executor_name,
                "channelId": run.channel_id,
                "status": run.status.name(),
                "message": run.message,
                "stepPath": run.step_path,
                "stepsRun": run.steps_run,
                "durationMs": run.duration_ms,
                "createdAt": iso(run.created_at),
            })
        });

        Ok(runs.collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_cells_from_being_formulas() {
        assert_eq!(csv_cell("say \"hi\""), "\"say \"\"hi\"\"\"");
        for text in ["=1+1", "  -2", "＠a", "\tb"] {
            assert_eq!(csv_cell(text), format!("\"'{text}\""));
        }
        assert_eq!(csv_cell(""), "\"\"");
    }

    #[test]
    fn counts_outcomes_by_day() {
        let period = Period::new("2027-01-01T05:00:00Z".parse().unwrap(), 7);
        assert_eq!(period.days[0], "2026-12-26");
        assert_eq!(period.days[6], "2027-01-01");
        let row = |day: &str, outcome: &str, count| Outcome {
            day: day.to_owned(),
            outcome: outcome.to_owned(),
            count,
        };
        let rows = [
            row("2027-01-01", "upheld", 2),
            row("2026-12-30", "upheld", 1),
            row("2026-12-30", "waiting", 4),
            row("2020-01-01", "upheld", 9),
        ];

        let figures = count_outcomes(&period, &rows, None);
        assert_eq!(figures["upheld"], 3);
        assert_eq!(figures["total"], 7);
        assert_eq!(figures["days"][4]["waiting"], 4);
        assert_eq!(figures["days"][5]["day"], "2026-12-31");
    }

    #[test]
    fn reads_its_own_cursors() {
        let at = "2027-01-01T05:00:00.123Z".to_owned();
        let id = "a".repeat(32);
        let cursor = json!(Cursor {
            at: at.clone(),
            id: id.clone()
        })
        .to_string();
        let cursor = read_cursor(&BASE64_URL_SAFE_NO_PAD.encode(cursor)).unwrap();
        assert_eq!((iso(cursor.0), cursor.1), (at, id));
        assert!(read_cursor("e30").is_none());
    }
}
