//! AI Auto Moderation from signals to cases, what flows and moderators decide on them, what's done
//! about it, and what a server's storage keeps.

use std::{collections::HashMap, sync::Arc, time::Duration};

use diesel::{
    QueryableByName, sql_query,
    sql_types::{BigInt, Integer, Text},
};
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use futures_util::future::join_all;
use jiff::{Timestamp, ToSpan};
use repaint_config::{
    Settings as _,
    detection::{Source, Subject, SubjectKind},
};
use repaint_database::tables::{
    DetectionActionStatus as Status, DetectionActionType as Type,
    DetectionCaseStatus as CaseStatus, DetectionCloseReason as Reason, DetectionGapReason,
    DetectionUndoStatus as Undo, InfractionAction,
};
use serde_json::{Value, json};
use tokio::time::timeout;

use super::{CHANNEL, GUILD, HOOK, MODERATORS, Scene, TARGET, change_settings, scene};
use crate::lib::{
    cache::Member,
    detection::{
        CaseDetail, CaseResult, CaseStep, Changes, FlagResult, MoveResult, NewGap, NewSignal,
        Observation, Producer, ReviewResult, SignalResult, Submission, Surface,
    },
    infractions::Order,
    media::CleanupPlan,
    settings::GuildSettings,
};

/// Kinds of a server's own: one that opens a case alone, and two that need each other.
const STRONG: &str = "repaint.content.custom.strong";
const WEAK: &str = "repaint.content.custom.weak";
const OTHER: &str = "repaint.content.custom.other";

const REVIEWER: &str = "400000000000000001";
const SOMEONE: &str = "400000000000000003";
/// An age-restricted channel for alerts.
const ALERTS: &str = "300000000000000002";

const HOURS_A_DAY: i64 = 24;

fn steps() -> Value {
    json!([
        { "type": "DeleteContent" },
        { "type": "Infraction", "action": "Mute", "duration": "1h" },
        { "type": "Notify" },
        { "type": "Log" },
    ])
}

/// A flow that hears everything from scans and risk checks, with something changed.
fn flow(id: &str, changes: Value) -> Value {
    let mut flow = json!({
        "id": id, "name": id, "listens": { "sources": ["Content", "Risk"] },
        "levels": [{ "min_score": 100, "review": "manual", "steps": steps() }],
    });
    for (key, value) in changes.as_object().unwrap() {
        flow[key] = value.clone();
    }
    flow
}

fn reviewed() -> Value {
    flow("main", json!({}))
}

fn automatic() -> Value {
    let level = json!({ "min_score": 100, "review": "automatic", "steps": steps() });
    flow("main", json!({ "levels": [level] }))
}

fn about(id: &str) -> Subject {
    Subject {
        kind: SubjectKind::Member,
        id: id.to_owned(),
        member_id: None,
    }
}

fn signal(kind: &str) -> NewSignal {
    NewSignal::new(kind, about(TARGET), 0.9)
}

fn signal_about(id: &str) -> NewSignal {
    NewSignal::new(STRONG, about(id), 0.9)
}

fn message(kind: &str, id: &str) -> NewSignal {
    let subject = Subject {
        kind: SubjectKind::Message,
        id: id.to_owned(),
        member_id: Some(TARGET.to_owned()),
    };
    NewSignal {
        channel_id: Some(CHANNEL.to_owned()),
        content: Some(json!({ "text": "flagged message text" })),
        ..NewSignal::new(kind, subject, 0.9)
    }
}

fn long_text() -> Option<Value> {
    Some(json!({ "text": "x".repeat(5_000) }))
}

/// Members whose IDs are easy to tell apart.
fn members(from: usize, count: usize) -> impl Iterator<Item = String> {
    (from..from + count).map(|index| (700_000_000_000_000_000 + index).to_string())
}

#[derive(QueryableByName)]
struct Number {
    #[diesel(sql_type = BigInt)]
    number: i64,
}

#[derive(QueryableByName)]
struct Row {
    #[diesel(sql_type = Integer)]
    id: i32,
    #[diesel(sql_type = Text)]
    about: String,
}

/// A server with AI Auto Moderation on.
struct Bench {
    scene: Scene,
    settings: Arc<GuildSettings>,
}

async fn bench(name: &str, flows: Value) -> Bench {
    let scene = scene(name).await;
    let settings = scene.app.settings.guild(GUILD.parse().unwrap()).await;
    let mut bench = Bench {
        settings: settings.unwrap(),
        scene,
    };
    bench.set(flows, json!({})).await;
    bench
}

impl Bench {
    /// Replaces the flows, and the other settings that are given.
    async fn set(&mut self, flows: Value, more: Value) {
        let own = |id: &str, weight: i64| {
            json!({
                "id": id, "name": id, "instructions": "Look for it.",
                "weight": weight, "min_confidence": 0.3,
            })
        };

        let signals = json!([own("strong", 100), own("weak", 40), own("other", 40)]);
        change_settings(&self.scene.app, |data| {
            let mut detection = json!({
                "enabled": true, "flows": flows, "reviewer_roles": [MODERATORS],
                "content_analysis": { "custom_signals": signals },
            });
            for (key, value) in more.as_object().unwrap() {
                detection[key] = value.clone();
            }
            data["detection"] = detection;
        })
        .await;
        let id = GUILD.parse().unwrap();
        self.settings = self.scene.app.settings.guild(id).await.unwrap();
    }

    async fn observe(&self, source: Source, observation: Observation) -> Submission {
        let producer = Producer::Own(source);
        self.scene
            .app
            .store_observation(&self.settings, &producer, &observation, &[])
            .await
            .unwrap()
    }

    /// Stores signals and decides on them, but runs nothing yet.
    async fn submit(&self, signals: Vec<NewSignal>) -> Submission {
        let gaps = Vec::new();
        self.observe(Source::Content, Observation { signals, gaps })
            .await
    }

    /// The same for signals that change one case.
    async fn open(&self, signals: Vec<NewSignal>) -> CaseResult {
        let mut done = self.submit(signals).await;
        assert_eq!(done.cases.len(), 1, "{done:?}");
        done.cases.remove(0)
    }

    async fn detail(&self, id: i32) -> CaseDetail {
        let found = self.scene.app.load_case(&self.settings, id).await;
        found.unwrap().unwrap()
    }

    async fn action(&self, id: i32, kind: Type) -> CaseStep {
        let actions = self.detail(id).await.actions;
        actions.into_iter().find(|it| it.type_ == kind).unwrap()
    }

    /// What became of a case's actions, in their order.
    async fn actions(&self, id: i32) -> Vec<(Type, Status)> {
        let actions = self.detail(id).await.actions.into_iter();
        actions.map(|it| (it.type_, it.status)).collect()
    }

    async fn judge(&self, id: i32, is_confirmed: bool) -> ReviewResult {
        let moderator = REVIEWER.parse().unwrap();
        self.scene
            .app
            .store_verdict(&self.settings, id, moderator, is_confirmed, None)
            .await
            .unwrap()
    }

    /// Has Repaint do what its cases want, and waits for it.
    async fn settle(&self) {
        let id = self.settings.id;
        self.scene.app.settle_cases(id, Changes::default()).await;
        self.finish().await;
    }

    async fn finish(&self) {
        self.scene.app.tasks.close();
        self.scene.app.tasks.wait().await;
        self.scene.app.tasks.reopen();
    }

    async fn run(&self, sql: &str) {
        let mut connection = self.scene.app.database.get().await.unwrap();
        connection.batch_execute(sql).await.unwrap();
    }

    async fn number(&self, sql: &str) -> i64 {
        let mut connection = self.scene.app.database.get().await.unwrap();
        let sql = format!("SELECT ({sql})::bigint AS number");
        let found: Number = sql_query(sql).get_result(&mut connection).await.unwrap();
        found.number
    }

    async fn count(&self, table: &str) -> i64 {
        self.number(&format!(r#"SELECT count(*) FROM "{table}""#))
            .await
    }

    async fn open_cases(&self) -> i64 {
        let count = self.scene.app.count_open_cases(&self.settings).await;
        count.unwrap()
    }

    /// Makes everything that's stored older, as if time had passed.
    async fn pass(&self, hours: i64) {
        self.run(&format!(
            r#"DO $$ DECLARE found record; BEGIN
                FOR found IN SELECT table_name, string_agg(format(
                        '%I = %I - interval ''{hours} hours''', column_name, column_name), ', ')
                        AS changes
                    FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name LIKE 'Detection%'
                        AND data_type LIKE 'timestamp%'
                    GROUP BY table_name
                LOOP EXECUTE format('UPDATE %I SET %s', found.table_name, found.changes);
                END LOOP;
            END $$"#
        ))
        .await;
    }

    async fn expire(&self) {
        let expired = self.scene.app.expire_detection(&self.settings).await;
        expired.unwrap();
    }

    async fn usage(&self) -> i64 {
        let usage = self.scene.app.detection_usage(&self.settings).await;
        usage.unwrap()
    }

    /// Checks that the recorded usage is what the rows add up to.
    async fn check_usage(&self) {
        let tables = [
            "Signal",
            "Case",
            "CaseEvent",
            "Action",
            "Gap",
            "FlowDay",
            "KindDay",
        ];

        let sizes = tables
            .map(|name| format!(r#"SELECT size FROM "Detection{name}""#))
            .join(" UNION ALL ");
        let sql = format!("SELECT coalesce(sum(size), 0) FROM ({sizes}) sizes");
        assert_eq!(self.usage().await, self.number(&sql).await);
    }

    async fn empty(&self) {
        let tables = [
            "Signal",
            "Case",
            "CaseSignal",
            "CaseEvent",
            "Action",
            "Gap",
            "FlowDay",
            "KindDay",
        ];

        let tables = tables
            .map(|name| format!(r#""Detection{name}""#))
            .join(", ");
        self.run(&format!(
            r#"TRUNCATE {tables}, "GuildStorageUsage", "IdCounter" CASCADE"#
        ))
        .await;
    }

    fn member(&self, id: &str) -> Arc<Member> {
        let id = id.parse().unwrap();
        self.scene.app.cache.member(self.settings.id, id).unwrap()
    }

    fn join(&self, id: &str, more: Value) {
        let mut member = json!({
            "guild_id": GUILD, "user": { "id": id, "username": "member" }, "roles": [],
        });
        for (key, value) in more.as_object().unwrap() {
            member[key] = value.clone();
        }

        let cache = &self.scene.app.cache;
        cache
            .apply("GUILD_MEMBER_ADD", &member.to_string())
            .unwrap();
    }
}

fn ids(done: &Submission) -> Vec<i32> {
    let ids = done.signals.iter().map(|result| match result {
        SignalResult::Stored(id) => *id,
        other => panic!("{other:?}"),
    });
    ids.collect()
}

#[tokio::test]
async fn cases_open_and_grow() {
    let mut bench = bench("detection_cases", json!([reviewed()])).await;

    // One kind of weak signal opens nothing, and both count once another kind joins.
    assert!(bench.submit(vec![signal(WEAK)]).await.cases.is_empty());
    assert!(bench.submit(vec![signal(WEAK)]).await.cases.is_empty());
    let opened = bench.open(vec![signal(OTHER)]).await;
    assert!(opened.is_new && opened.alerts_band == Some(1));
    let detail = bench.detail(opened.case_id).await;
    assert_eq!((detail.case.score, detail.signals.len()), (120, 3));

    // More joins the open case, which alerts only for new bands.
    bench.empty().await;
    let opened = bench.open(vec![signal(STRONG)]).await;
    let quiet = bench.open(vec![signal(WEAK)]).await;
    assert_eq!(quiet.case_id, opened.case_id);
    assert!(!quiet.is_new && quiet.alerts_band.is_none());

    let louder = bench.open(vec![signal(STRONG)]).await;
    assert_eq!(louder.alerts_band, Some(3));
    assert_eq!(bench.detail(opened.case_id).await.case.score, 240);
    assert_eq!(bench.open_cases().await, 1);

    // Its history has each step, in order.
    bench.empty().await;
    let id = bench.open(vec![signal(STRONG)]).await.case_id;
    bench.open(vec![signal(STRONG)]).await;
    let events = bench.detail(id).await.events;
    let history: Vec<_> = events
        .iter()
        .map(|event| (event.type_.name(), event.score))
        .collect();
    assert_eq!(
        history,
        [
            ("Opened", 100),
            ("SignalAttached", 100),
            ("BandRaised", 100),
            ("ActionsDecided", 100),
            ("SignalAttached", 200),
            ("BandRaised", 200),
        ]
    );
    assert!(events.iter().all(|event| event.actor_type.name() == "Flow"));

    // A signal that was in a case doesn't count for the next one.
    bench.empty().await;
    let first = bench.open(vec![signal(STRONG)]).await.case_id;
    bench.judge(first, false).await;
    assert!(bench.submit(vec![signal(WEAK)]).await.cases.is_empty());
    let second = bench.open(vec![signal(STRONG)]).await.case_id;
    assert_ne!(first, second);
    assert_eq!(bench.detail(second).await.case.score, 140);

    // One that's sent again isn't counted again.
    bench.empty().await;
    let again = NewSignal {
        idempotency_key: Some("retry".to_owned()),
        ..signal(STRONG)
    };
    let first = bench.submit(vec![again.clone()]).await;
    let second = bench.submit(vec![again]).await;
    assert_eq!(second.signals, [SignalResult::Duplicate(ids(&first)[0])]);
    assert!(second.cases.is_empty());

    // Unknown kinds aren't stored, and kinds that are off only are.
    bench.empty().await;
    let unknown = bench
        .submit(vec![signal("repaint.content.custom.no")])
        .await
        .signals;
    assert!(matches!(unknown[..], [SignalResult::Rejected(_)]));
    assert_eq!(bench.count("DetectionSignal").await, 0);

    let off =
        json!([{ "id": "strong", "name": "strong", "instructions": "It.", "enabled": false }]);
    let off = json!({ "content_analysis": { "custom_signals": off } });
    bench.set(json!([reviewed()]), off).await;
    let stored = bench.submit(vec![signal(STRONG)]).await;
    assert!(stored.signals[0].is_stored() && stored.cases.is_empty());

    // With everything off, nothing is stored at all.
    bench.empty().await;
    bench
        .set(json!([reviewed()]), json!({ "enabled": false }))
        .await;
    let gap = NewGap {
        input: "media".to_owned(),
        reason: DetectionGapReason::Timeout,
        subject: about(TARGET),
        observed_at: None,
    };

    let observation = Observation {
        signals: vec![signal(STRONG)],
        gaps: vec![gap],
    };
    let done = bench.observe(Source::Content, observation).await;
    assert_eq!(done.signals, [SignalResult::Disabled]);
    assert_eq!(bench.count("DetectionSignal").await, 0);
    assert_eq!(bench.count("DetectionGap").await, 0);
}

#[tokio::test]
async fn flows_choose_what_they_hear_and_gather() {
    let per_message = flow("per-message", json!({ "case_subject": "signal" }));
    let flows = json!([reviewed(), per_message]);
    let mut bench = bench("detection_flows", flows).await;

    let one = "310000000000000001";
    let two = "310000000000000002";
    bench.submit(vec![message(STRONG, one)]).await;
    bench.submit(vec![message(STRONG, two)]).await;

    let mut connection = bench.scene.app.database.get().await.unwrap();
    let rows: Vec<Row> = sql_query(
        r#"SELECT score AS id, concat(flow_id, ' ', subject_id) AS about
            FROM "DetectionCase" ORDER BY about"#,
    )
    .load(&mut connection)
    .await
    .unwrap();
    drop(connection);

    let rows: Vec<_> = rows
        .iter()
        .map(|row| (row.id, row.about.as_str()))
        .collect();
    let expected = [
        format!("main {TARGET}"),
        format!("per-message {one}"),
        format!("per-message {two}"),
    ];
    let expected: Vec<_> = [200, 100, 100]
        .into_iter()
        .zip(expected.iter().map(String::as_str))
        .collect();
    assert_eq!(rows, expected);

    // A channel's signals stay about the channel.
    bench.empty().await;
    let spike = "repaint.risk.channel_spike";
    let weights = json!({ "signals": { spike: { "enabled": true, "weight": 100 } } });
    bench.set(json!([reviewed()]), weights).await;

    let subject = Subject {
        kind: SubjectKind::Channel,
        ..about(CHANNEL)
    };
    let observation = Observation {
        signals: vec![NewSignal::new(spike, subject, 1.0)],
        ..Observation::default()
    };
    let done = bench.observe(Source::Risk, observation.clone()).await;
    let case = bench.detail(done.cases[0].case_id).await.case;
    assert_eq!((&*case.subject_id, case.member_id), (CHANNEL, None));

    // Scans can't send what only risk checks may.
    let refused = bench.observe(Source::Content, observation).await;
    assert!(matches!(refused.signals[..], [SignalResult::Rejected(_)]));

    // A flow that doesn't listen opens nothing.
    bench.empty().await;
    let deaf = flow("risk", json!({ "listens": { "sources": ["Risk"] } }));
    bench.set(json!([deaf]), json!({})).await;
    assert!(bench.submit(vec![signal(STRONG)]).await.cases.is_empty());

    // Flows past the plan's limit are paused, and so are custom signals.
    bench.empty().await;
    let flows = (0..6).map(|index| flow(&format!("flow{index}"), json!({})));
    let signals = (0..11).map(
        |index| json!({ "id": format!("own{index}"), "name": format!("Own {index}"), "instructions": "It." }),
    );
    let more = json!({ "content_analysis": { "custom_signals": signals.collect::<Value>() } });
    bench.set(flows.collect(), more).await;

    let kind = |index: usize| format!("repaint.content.custom.own{index}");
    let done = bench
        .submit(vec![signal(&kind(9)), signal(&kind(10))])
        .await;
    assert!(done.signals[0].is_stored());
    assert!(matches!(done.signals[1], SignalResult::Rejected(_)));
    assert_eq!(done.cases.len(), 5);
}

#[tokio::test]
async fn levels_act_or_wait() {
    use Status::{Cancelled, Pending, Proposed};
    use Type::{DeleteContent, Infraction, Log, Notify};

    let mut bench = bench("detection_levels", json!([automatic()])).await;
    let all = |one, two| {
        [
            (DeleteContent, one),
            (Infraction, one),
            (Notify, two),
            (Log, two),
        ]
    };

    // An automatic level acts and closes.
    let done = bench.open(vec![signal(STRONG)]).await;
    assert_eq!(done.status, CaseStatus::AutoResolved);
    assert_eq!(bench.actions(done.case_id).await, all(Pending, Pending));
    let case = bench.detail(done.case_id).await.case;
    assert_eq!(case.close_reason, Some(Reason::FlowPolicy));
    assert_eq!(case.closed_by_id.as_deref(), Some("main"));

    // A moderator can still give a verdict, but only once.
    let first = bench.judge(done.case_id, false).await;
    assert!(matches!(first, ReviewResult::Reviewed(_)));
    let second = bench.judge(done.case_id, false).await;
    assert!(matches!(second, ReviewResult::AlreadyClosed));
    assert!(matches!(
        bench.judge(99, true).await,
        ReviewResult::NotFound
    ));

    // It waits until signals are confident enough.
    bench.empty().await;
    let unsure = NewSignal {
        confidence: 0.4,
        ..message(STRONG, "310000000000000001")
    };
    let held = bench.open(vec![unsure]).await;
    assert_eq!(held.status, CaseStatus::Open);
    assert_eq!(bench.actions(held.case_id).await, all(Proposed, Pending));

    let sure = bench
        .submit(vec![message(STRONG, "310000000000000002")])
        .await;
    assert_eq!(sure.cases[0].status, CaseStatus::AutoResolved);
    assert_eq!(bench.actions(held.case_id).await, all(Pending, Pending));

    // What's approved then names only the signals that may justify it.
    let action = bench.action(held.case_id, DeleteContent).await;
    assert_eq!(action.signal_ids, Some(ids(&sure)));

    // Neither unsure signals nor a fallback's justify acting, but alerts cover them.
    bench.empty().await;
    let unsure = NewSignal {
        confidence: 0.4,
        ..message(WEAK, "310000000000000002")
    };
    let fallback = NewSignal {
        fallback: true,
        ..message(OTHER, "310000000000000003")
    };

    let sure = message(STRONG, "310000000000000001");
    let done = bench.submit(vec![sure, unsure, fallback]).await;
    let id = done.cases[0].case_id;
    let all_ids = ids(&done);
    for kind in [DeleteContent, Infraction] {
        let action = bench.action(id, kind).await;
        assert_eq!(action.signal_ids, Some(vec![all_ids[0]]));
    }

    let mut told = bench.action(id, Notify).await.signal_ids.unwrap();
    told.sort_unstable();
    assert_eq!(told, all_ids);

    // A manual level waits. Confirming runs what it proposed, and dismissing drops it.
    bench.empty().await;
    bench.set(json!([reviewed()]), json!({})).await;
    let id = bench.open(vec![signal(STRONG)]).await.case_id;
    assert_eq!(bench.actions(id).await, all(Proposed, Pending));
    let ReviewResult::Reviewed(case) = bench.judge(id, true).await else {
        panic!("it wasn't reviewed");
    };

    assert_eq!(case.status, CaseStatus::Confirmed);
    assert_eq!(case.closed_by_id.as_deref(), Some(REVIEWER));
    assert_eq!(bench.actions(id).await, all(Pending, Pending));
    let action = bench.action(id, Infraction).await;
    assert_eq!(action.decided_by_id.as_deref(), Some(REVIEWER));

    bench.empty().await;
    let id = bench.open(vec![signal(STRONG)]).await.case_id;
    bench.judge(id, false).await;
    assert_eq!(bench.actions(id).await, all(Cancelled, Cancelled));

    // Confirming covers every signal that counted, even those that expired since.
    bench.empty().await;
    let first = bench
        .submit(vec![message(STRONG, "310000000000000001")])
        .await;
    let unsure = NewSignal {
        confidence: 0.1,
        ..message(OTHER, "310000000000000003")
    };
    let later = bench
        .submit(vec![message(WEAK, "310000000000000002"), unsure])
        .await;

    bench.pass(HOURS_A_DAY + 1).await;
    let id = first.cases[0].case_id;
    bench.judge(id, true).await;
    let mut covered = bench.action(id, DeleteContent).await.signal_ids.unwrap();
    covered.sort_unstable();
    assert_eq!(covered, [ids(&first)[0], ids(&later)[0]]);

    // A higher level can act where a lower one waited.
    bench.empty().await;
    let levels = json!([
        { "min_score": 100, "review": "manual", "steps": [{ "type": "Notify" }] },
        { "min_score": 200, "review": "automatic", "steps": steps() },
    ]);
    let mixed = flow("main", json!({ "levels": levels }));
    bench.set(json!([mixed]), json!({})).await;

    let low = bench.open(vec![signal(STRONG)]).await;
    let high = bench.open(vec![signal(STRONG)]).await;
    assert_eq!(low.status, CaseStatus::Open);
    assert_eq!(
        (high.case_id, high.status),
        (low.case_id, CaseStatus::AutoResolved)
    );
    assert_eq!(bench.actions(low.case_id).await.len(), 5);
}

#[tokio::test]
async fn full_queues_overflow_as_flows_say() {
    let mut bench = bench("detection_queue", json!([reviewed()])).await;
    let limit = 50;
    let fill = |count| members(0, count).map(|id| signal_about(&id)).collect();
    let late = members(900, 1).next().unwrap();

    // Refusing opens nothing, and the signal still counts once there's room.
    bench.submit(fill(limit)).await;
    let refused = bench.submit(vec![signal_about(&late)]).await;
    assert!(refused.signals[0].is_stored() && refused.cases.is_empty());
    assert_eq!(refused.full_flows, ["main"]);

    // Open cases still take signals.
    let first = members(0, 1).next().unwrap();
    let grown = bench.open(vec![signal_about(&first)]).await;
    assert!(!grown.is_new);
    bench.judge(grown.case_id, true).await;

    let weak = NewSignal {
        kind: WEAK.to_owned(),
        ..signal_about(&late)
    };
    let opened = bench.open(vec![weak]).await;
    assert!(opened.is_new);
    assert_eq!(bench.detail(opened.case_id).await.case.score, 140);

    // The oldest case makes room.
    bench.empty().await;
    let overflow = |how: &str| json!([flow("main", json!({ "overflow": how }))]);
    bench.set(overflow("expire_oldest"), json!({})).await;
    let oldest = bench.open(fill(1)).await.case_id;
    bench.pass(1).await;
    bench.submit(fill(limit)).await;

    let done = bench.open(vec![signal_about(&late)]).await;
    assert_eq!((done.is_new, done.expired_case_id), (true, Some(oldest)));
    let case = bench.detail(oldest).await.case;
    assert_eq!(case.status, CaseStatus::Expired);
    assert_eq!(case.close_reason, Some(Reason::OverflowExpired));
    assert_eq!(bench.open_cases().await, limit as i64);

    // New cases act at once instead of taking a place.
    bench.empty().await;
    bench.set(overflow("close_automatically"), json!({})).await;
    bench.submit(fill(limit)).await;
    let done = bench.open(vec![signal_about(&late)]).await;
    assert_eq!(done.status, CaseStatus::AutoResolved);

    let case = bench.detail(done.case_id).await.case;
    assert_eq!(case.close_reason, Some(Reason::OverflowClosed));
    let punishment = bench.action(done.case_id, Type::Infraction).await;
    assert_eq!(punishment.status, Status::Pending);
    assert_eq!(bench.open_cases().await, limit as i64);

    // One that closes by itself never needed a place.
    bench.set(json!([automatic()]), json!({})).await;
    let another = members(901, 1).next().unwrap();
    let done = bench.submit(vec![signal_about(&another)]).await;
    assert_eq!(done.cases[0].status, CaseStatus::AutoResolved);
    assert!(done.full_flows.is_empty());

    // Cases past their age give up their places before upkeep comes around.
    bench.set(json!([reviewed()]), json!({})).await;
    bench.pass(15 * HOURS_A_DAY).await;
    assert!(bench.open(vec![signal_about(&late)]).await.is_new);
    assert_eq!(bench.open_cases().await, 1);
}

#[tokio::test]
async fn cases_open_one_at_a_time() {
    let bench = bench("detection_races", json!([reviewed()])).await;
    let done = join_all((0..8).map(|_| bench.submit(vec![signal(STRONG)]))).await;
    let new = done.iter().flat_map(|done| &done.cases);
    assert_eq!(new.filter(|case| case.is_new).count(), 1);
    assert_eq!(bench.count("DetectionCase").await, 1);
    let score = r#"SELECT max(score) FROM "DetectionCase""#;
    assert_eq!(bench.number(score).await, 800);

    bench.empty().await;
    let first = members(0, 47).map(|id| signal_about(&id)).collect();
    bench.submit(first).await;

    let rush: Vec<_> = members(100, 10).collect();
    let rush = rush.iter().map(|id| bench.submit(vec![signal_about(id)]));
    let done = join_all(rush).await;
    assert_eq!(done.iter().map(|done| done.cases.len()).sum::<usize>(), 3);
    let refused = done.iter().filter(|done| !done.full_flows.is_empty());
    assert_eq!(refused.count(), 7);
    assert_eq!(bench.open_cases().await, 50);
}

#[tokio::test]
async fn cases_say_what_was_not_checked() {
    let bench = bench("detection_gaps", json!([reviewed()])).await;
    let gap = || NewGap {
        input: "profile_banner".to_owned(),
        reason: DetectionGapReason::Timeout,
        subject: about(TARGET),
        observed_at: None,
    };

    let missed = |count| Observation {
        gaps: (0..count).map(|_| gap()).collect(),
        ..Observation::default()
    };
    let noted = [("profile_banner".to_owned(), DetectionGapReason::Timeout)];

    // Something that wasn't checked opens no case, but one that opens later says so.
    bench.observe(Source::Content, missed(3)).await;
    assert_eq!(bench.count("DetectionCase").await, 0);
    let id = bench.open(vec![signal(STRONG)]).await.case_id;
    assert_eq!(bench.detail(id).await.gaps(), noted);

    bench.judge(id, true).await;
    bench.pass(15 * HOURS_A_DAY).await;
    bench.expire().await;
    assert_eq!(bench.count("DetectionGap").await, 0);
    assert_eq!(bench.detail(id).await.gaps(), noted);

    // An open case notes it without changing its score.
    bench.empty().await;
    let id = bench.open(vec![signal(STRONG)]).await.case_id;
    assert!(bench.detail(id).await.gaps().is_empty());
    let done = bench.observe(Source::Content, missed(1)).await;
    assert!(done.cases.is_empty());
    let detail = bench.detail(id).await;
    assert_eq!((detail.case.score, &*detail.gaps()), (100, &noted[..]));

    // What was written never gets into the history.
    bench.empty().await;
    let id = bench
        .open(vec![message(STRONG, "310000000000000001")])
        .await;
    let detail = bench.detail(id.case_id).await;
    assert!(detail.signals[0].0.has_content());
    let history = format!("{:?}{:?}", detail.events, detail.actions);
    assert!(!history.contains("flagged message"));
}

#[tokio::test]
async fn servers_stay_apart() {
    let bench = bench("detection_servers", json!([reviewed()])).await;
    let other = GuildSettings::new(
        "100000000000000002".parse().unwrap(),
        repaint_config::Guild::read(serde_json::to_value(&bench.settings.data).unwrap()).unwrap(),
        bench.settings.plan.clone(),
        Arc::clone(&bench.scene.app.cache),
        Arc::clone(&bench.scene.app.errors),
    );

    let other = Bench {
        settings: Arc::new(other.unwrap()),
        scene: bench.scene,
    };
    let bench = Bench {
        scene: Scene {
            app: Arc::clone(&other.scene.app),
            discord: super::fakes::FakeDiscord::start().await,
            relay: other.scene.relay.clone(),
        },
        settings: bench.settings,
    };

    // The same member's signals in two servers don't add up, and keys only count in one.
    bench.submit(vec![signal(WEAK)]).await;
    assert!(other.submit(vec![signal(OTHER)]).await.cases.is_empty());
    let keyed = || NewSignal {
        idempotency_key: Some("shared".to_owned()),
        ..signal(STRONG)
    };
    let id = bench.open(vec![keyed(), keyed()]).await.case_id;

    let there = other.open(vec![keyed()]).await.case_id;
    assert_eq!((id, there), (1, 1));
    other.judge(there, false).await;
    assert!(bench.detail(id).await.case.is_open());

    // Neither reads, reviews nor counts the other's.
    bench.open(vec![signal_about(SOMEONE)]).await;
    assert!(
        other
            .scene
            .app
            .load_case(&other.settings, 2)
            .await
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        other.judge(2, false).await,
        ReviewResult::NotFound
    ));
    assert_eq!((bench.open_cases().await, other.open_cases().await), (2, 0));

    let before = bench.usage().await;
    let plan = CleanupPlan {
        target: 0,
        created_before: None,
        takes_newer: false,
    };
    let app = &other.scene.app;
    app.clean_detection(&other.settings, plan).await.unwrap();
    assert_eq!(bench.usage().await, before);
}

#[tokio::test]
async fn storage_is_counted_and_runs_out() {
    let second = flow("second", json!({}));
    let bench = bench("detection_storage", json!([automatic(), second])).await;
    let texts = NewSignal {
        content: long_text(),
        ..signal(WEAK)
    };
    let observation = Observation {
        signals: vec![message(STRONG, "310000000000000001"), texts],
        gaps: vec![NewGap {
            input: "avatar".to_owned(),
            reason: DetectionGapReason::Timeout,
            subject: about(SOMEONE),
            observed_at: None,
        }],
    };

    let done = bench.observe(Source::Content, observation).await;
    bench.check_usage().await;
    let open = done
        .cases
        .iter()
        .find(|case| case.status == CaseStatus::Open);
    bench.judge(open.unwrap().case_id, false).await;
    bench.check_usage().await;
    bench.pass(15 * HOURS_A_DAY).await;
    bench.expire().await;
    bench.check_usage().await;
    assert!(bench.usage().await > 0);

    // Nearly full, texts are left out, and the case says so.
    let fill = async |bytes: i64| {
        let sql = format!(r#"UPDATE "GuildStorageUsage" SET bytes = {bytes}"#);
        bench.run(&sql).await;
    };
    let quota = 256 * 1_024 * 1_024;
    fill(quota * 9 / 10 - 1_000).await;
    let long = NewSignal {
        content: long_text(),
        ..signal_about(SOMEONE)
    };
    let done = bench.submit(vec![long]).await;
    assert!(matches!(
        done.signals[..],
        [SignalResult::StoredWithoutContent(_)]
    ));
    assert!(done.is_storage_full);

    let case = done
        .cases
        .iter()
        .find(|case| case.status == CaseStatus::Open);
    let id = case.unwrap().case_id;
    let detail = bench.detail(id).await;
    assert_eq!(detail.signals[0].0.content, None);
    let missing = (
        "evidence_content".to_owned(),
        DetectionGapReason::StorageFull,
    );
    assert!(detail.gaps().contains(&missing));

    // Full, signals are refused, but cases can still be reviewed.
    fill(quota).await;
    let done = bench.submit(vec![signal(STRONG)]).await;
    assert_eq!(done.signals, [SignalResult::Refused]);
    assert!(done.is_storage_full);
    let verdict = bench.judge(id, true).await;
    assert!(matches!(verdict, ReviewResult::Reviewed(_)));
}

#[tokio::test]
async fn old_things_expire() {
    let mut bench = bench("detection_expiry", json!([reviewed()])).await;

    // A signal that expires stops counting, and its case stays open.
    let short = NewSignal {
        expires_at: Some(Timestamp::now() + 1.hour()),
        ..signal(STRONG)
    };
    let id = bench.open(vec![short, signal(WEAK)]).await.case_id;
    bench.pass(2).await;
    bench.expire().await;

    let detail = bench.detail(id).await;
    let case = &detail.case;
    assert!(case.is_open());
    assert_eq!((case.score, case.peak_score, case.band), (40, 140, 0));
    let last = detail.events.last().unwrap();
    assert_eq!(last.type_.name(), "SignalsExpired");

    // A case that waits too long expires with what it proposed. That works while it's all off.
    let off = json!({ "enabled": false });
    bench.set(json!([reviewed()]), off).await;
    bench.pass(14 * HOURS_A_DAY).await;
    bench.expire().await;
    let case = bench.detail(id).await.case;
    assert_eq!(case.status, CaseStatus::Expired);
    assert_eq!(case.close_reason, Some(Reason::AgeLimit));

    let statuses: Vec<_> = bench.actions(id).await.iter().map(|(_, it)| *it).collect();
    let gone = Status::Cancelled;
    let kept = Status::Pending;
    assert_eq!(statuses, [gone, gone, kept, kept]);

    // Signals in no case go after two weeks.
    bench.empty().await;
    bench.set(json!([reviewed()]), json!({})).await;
    bench.submit(vec![signal(WEAK)]).await;
    bench.pass(13 * HOURS_A_DAY).await;
    bench.expire().await;

    assert_eq!(bench.count("DetectionSignal").await, 1);
    bench.pass(2 * HOURS_A_DAY).await;
    bench.expire().await;
    assert_eq!(bench.count("DetectionSignal").await, 0);
    bench.check_usage().await;

    // A closed case keeps its signals and history, but not what was written.
    bench.set(json!([automatic()]), json!({})).await;
    let text = NewSignal {
        content: long_text(),
        ..signal(STRONG)
    };
    let id = bench.open(vec![text.clone()]).await.case_id;
    bench.pass(15 * HOURS_A_DAY).await;
    bench.expire().await;

    let detail = bench.detail(id).await;
    let (signal, _) = &detail.signals[0];
    assert!(signal.content.is_none() && signal.content_removed_at.is_some());
    assert!(!detail.events.is_empty());
    bench.check_usage().await;

    // An open one keeps that too.
    bench.empty().await;
    bench.set(json!([reviewed()]), json!({})).await;
    let id = bench.open(vec![text]).await.case_id;
    bench.pass(13 * HOURS_A_DAY).await;
    bench.expire().await;
    assert_eq!(bench.detail(id).await.signals[0].0.content, long_text());
}

#[tokio::test]
async fn cleanups_take_the_least_needed_first() {
    let mut bench = bench("detection_cleanup", json!([reviewed()])).await;

    // An open case, a closed one, both with texts, and an expired signal in neither.
    let prepare = async |bench: &Bench| {
        bench.empty().await;
        let text = |id| NewSignal {
            content: long_text(),
            ..signal_about(id)
        };
        let open = bench.open(vec![text(TARGET)]).await.case_id;
        let closed = bench.open(vec![text(SOMEONE)]).await.case_id;
        bench.judge(closed, false).await;

        let unused = NewSignal {
            kind: WEAK.to_owned(),
            expires_at: Some(Timestamp::now() + 1.second()),
            ..signal_about("400000000000000009")
        };
        bench.submit(vec![unused]).await;
        bench.pass(1).await;

        open
    };

    let clean = async |bench: &Bench, target: i64, created_before, takes_newer| {
        let plan = CleanupPlan {
            target,
            created_before,
            takes_newer,
        };
        let app = &bench.scene.app;
        let left = app.clean_detection(&bench.settings, plan).await.unwrap();
        bench.check_usage().await;
        assert_eq!(left, bench.usage().await);
        let texts = r#"SELECT count(content) FROM "DetectionSignal""#;

        (
            bench.count("DetectionSignal").await,
            bench.number(texts).await,
            bench.count("DetectionCase").await,
        )
    };

    prepare(&bench).await;
    let used = bench.usage().await;
    assert_eq!(clean(&bench, used - 1, None, false).await, (2, 2, 2));
    prepare(&bench).await;
    let used = bench.usage().await;
    assert_eq!(clean(&bench, used - 3_000, None, false).await, (2, 1, 2));

    // Then closed cases go whole, and never an open one. A signal that still counts stays, and
    // isn't used again.
    let open = prepare(&bench).await;
    assert_eq!(clean(&bench, 0, None, false).await, (2, 1, 1));
    assert!(bench.detail(open).await.case.is_open());
    let weak = NewSignal {
        kind: WEAK.to_owned(),
        ..signal_about(SOMEONE)
    };
    assert!(bench.submit(vec![weak]).await.cases.is_empty());
    bench.pass(HOURS_A_DAY).await;
    assert_eq!(clean(&bench, 0, None, false).await, (1, 1, 1));

    // A rule for old things leaves newer ones, unless it may take those too.
    prepare(&bench).await;
    let old = Some(Timestamp::now() - HOURS_A_DAY.hours());
    assert_eq!(clean(&bench, 0, old, false).await, (3, 2, 2));
    assert_eq!(clean(&bench, 0, old, true).await, (2, 1, 1));

    // A case that still has something to do stays.
    bench.empty().await;
    bench.set(json!([automatic()]), json!({})).await;
    bench.open(vec![signal(STRONG)]).await;
    assert_eq!(clean(&bench, 0, None, false).await.2, 1);
}

#[tokio::test]
async fn actions_run_once_and_are_undone() {
    let bench = bench("detection_actions", json!([automatic()])).await;
    let discord = &bench.scene.discord;
    let dm = json!({ "id": "600000000000000001", "type": 1 });
    discord.answer("POST users/@me/channels", 200, dm);

    let edit = format!("PATCH guilds/{GUILD}/members/{TARGET}");
    let delete = format!("DELETE channels/{CHANNEL}/messages/310000000000000001");
    let asked = || -> Vec<(String, Value)> {
        let asked = discord.asked().into_iter();
        asked.map(|asked| (asked.what, asked.body)).collect()
    };
    let times = |asked: &[(String, Value)], what: &str| {
        let found = asked.iter().filter(|(own, _)| own.starts_with(what));
        found.count()
    };

    let id = bench
        .open(vec![message(STRONG, "310000000000000001")])
        .await
        .case_id;
    asked();
    bench.settle().await;
    let done = asked();
    let place = |what: &str| done.iter().position(|(own, _)| own.starts_with(what));
    assert!(place(&delete).unwrap() < place(&edit).unwrap(), "{done:?}");
    let until = &done[place(&edit).unwrap()].1["communication_disabled_until"];
    assert!(until.is_string());

    let punishment = bench.action(id, Type::Infraction).await;
    assert_eq!(punishment.status, Status::Succeeded);
    assert_eq!(punishment.infraction_id, Some(1));
    let app = &bench.scene.app;
    let target = TARGET.parse().unwrap();
    let infractions = async || {
        let found = app.infractions_of(bench.settings.id, target, Order::Oldest, None);
        found.await.unwrap()
    };
    let given = infractions().await;
    assert_eq!(given[0].action, InfractionAction::Mute);
    assert_eq!(
        given[0].reason.as_deref(),
        Some("AI Auto Moderation: strong.")
    );

    // There's nowhere to alert or log, which isn't a failure.
    let told = bench.action(id, Type::Notify).await;
    assert_eq!(told.error_code.as_deref(), Some("no_alert_channel"));
    bench.settle().await;
    let again = asked();
    assert_eq!(times(&again, &edit) + times(&again, &delete), 0);

    // A false positive lifts the timeout and removes its record. The message can't come back.
    let until = until.as_str().unwrap().replace('Z', "+00:00");
    bench.join(TARGET, json!({ "communication_disabled_until": until }));
    bench.judge(id, false).await;
    let undo = bench.action(id, Type::Infraction).await;
    assert_eq!(undo.undo_status, Some(Undo::Pending));
    let deletion = bench.action(id, Type::DeleteContent).await;
    assert_eq!(deletion.undo_status, None);
    bench.settle().await;
    let done = asked();
    assert_eq!(times(&done, &edit), 1);

    let lifted = done.iter().find(|(what, _)| *what == edit).unwrap();
    assert!(lifted.1["communication_disabled_until"].is_null());
    assert!(infractions().await.is_empty());
    let undone = bench.action(id, Type::Infraction).await;
    assert_eq!(undone.undo_status, Some(Undo::Succeeded));
    let events = bench.detail(id).await.events;
    let last = events.last().unwrap();
    assert_eq!(last.type_.name(), "ActionUndone");
    assert_eq!(last.actor_id.as_deref(), Some(REVIEWER));

    // What Discord refuses fails with a code, and the rest goes on.
    bench.empty().await;
    bench.join(TARGET, json!({}));
    discord.answer_instead(
        &edit,
        403,
        json!({ "code": 50_013, "message": "token abc" }),
    );
    let id = bench
        .open(vec![message(STRONG, "310000000000000001")])
        .await
        .case_id;
    bench.settle().await;

    let detail = bench.detail(id).await;
    let codes: HashMap<_, _> = detail
        .actions
        .iter()
        .map(|action| (action.type_.name(), (action.status, &action.error_code)))
        .collect();
    let refused = Some("missing_permissions".to_owned());
    assert_eq!(codes["Infraction"], (Status::Failed, &refused));
    assert_eq!(codes["DeleteContent"], (Status::Succeeded, &None));
    assert!(!format!("{detail:?}").contains("token abc"));
}

#[tokio::test]
async fn interrupted_actions_are_not_tried_again() {
    let bench = bench("detection_interrupted", json!([automatic()])).await;
    let id = bench
        .open(vec![message(STRONG, "310000000000000001")])
        .await
        .case_id;
    bench
        .run(
            r#"UPDATE "DetectionAction" SET status = 'Running',
                started_at = now() AT TIME ZONE 'UTC' - interval '1 hour'"#,
        )
        .await;
    bench.scene.discord.asked();
    bench.scene.app.maintain_detection().await.unwrap();
    bench.finish().await;
    bench.settle().await;

    for (kind, status) in bench.actions(id).await {
        assert_eq!(status, Status::Failed, "{kind:?}");
        let action = bench.action(id, kind).await;
        assert_eq!(action.error_code.as_deref(), Some("interrupted"));
    }

    let asked = bench.scene.discord.asked();
    let changes = asked.iter().filter(|asked| !asked.what.starts_with("GET"));
    assert_eq!(changes.count(), 0, "{asked:?}");
}

#[tokio::test]
async fn turning_it_off_cancels_what_waits() {
    let mut bench = bench("detection_off", json!([automatic()])).await;
    let id = bench
        .open(vec![message(STRONG, "310000000000000001")])
        .await
        .case_id;
    let off = json!({ "enabled": false });
    bench.set(json!([automatic()]), off).await;
    bench.settle().await;

    for (_, status) in bench.actions(id).await {
        assert_eq!(status, Status::Cancelled);
    }

    let verdict = bench.judge(id, false).await;
    assert!(matches!(verdict, ReviewResult::Reviewed(_)));
}

#[tokio::test]
async fn moderators_work_on_cases_from_alerts() {
    let mut bench = bench("detection_alerts", json!([])).await;
    let webhook = json!({
        "id": "500000000000000001", "channel_id": ALERTS,
        "url": format!("https://discord.com/api/{HOOK}"),
    });
    let alerts = json!({ "alerts": { "webhook": webhook, "mention_roles": [MODERATORS] } });
    bench.set(json!([reviewed()]), alerts).await;
    let channel = |nsfw: bool| {
        json!({ "id": ALERTS, "guild_id": GUILD, "type": 0, "name": "alerts", "nsfw": nsfw })
            .to_string()
    };
    let cache = &bench.scene.app.cache;
    cache.apply("CHANNEL_CREATE", &channel(true)).unwrap();

    let discord = &bench.scene.discord;
    let place = json!({
        "id": "500000000000000001", "type": 1, "guild_id": GUILD, "channel_id": ALERTS,
        "application_id": super::ME, "token": "hook", "name": "Repaint",
    });
    discord.answer(&format!("GET {HOOK}"), 200, place);
    bench.join(REVIEWER, json!({ "roles": [MODERATORS] }));

    // The alert shows the case, and mentions whoever should look.
    let one = "310000000000000001";
    let two = "310000000000000002";
    let id = bench
        .open(vec![message(STRONG, one), message(STRONG, two)])
        .await
        .case_id;
    discord.asked();
    bench.settle().await;

    let asked = discord.asked();
    let sent = |asked: &[super::fakes::Asked], what: &str| -> Vec<String> {
        let sent = asked.iter().filter(|asked| asked.what.starts_with(what));
        sent.map(|asked| asked.raw.clone()).collect()
    };
    let alert = sent(&asked, &format!("POST {HOOK}"));
    assert_eq!(alert.len(), 1, "{asked:?}");
    assert!(alert[0].contains(TARGET) && alert[0].contains("flagged message text"));
    assert!(alert[0].contains(&format!("<@&{MODERATORS}>")));

    // Someone who isn't a reviewer can't do anything.
    let app = &bench.scene.app;
    let settings = &bench.settings;
    let reviewer = bench.member(REVIEWER);
    let outsider = bench.member(TARGET);
    let refused = app.delete_case_messages(settings, &outsider, id, Surface::Alert);
    assert!(!refused.await.unwrap().is_done);

    // Once a moderator deleted the messages, the flow doesn't propose to any more.
    let deleted = app
        .delete_case_messages(settings, &reviewer, id, Surface::Alert)
        .await
        .unwrap();
    assert_eq!(
        (deleted.is_done, &*deleted.text),
        (true, "Deleted 2 messages.")
    );
    let action = bench.action(id, Type::DeleteContent).await;
    assert_eq!(action.status, Status::Cancelled);
    assert_eq!(action.error_code.as_deref(), Some("messages_deleted"));
    let asked = discord.asked();
    for id in [one, two] {
        let delete = format!("DELETE channels/{CHANNEL}/messages/{id}");
        assert_eq!(sent(&asked, &delete).len(), 1);
    }

    let edit = format!("PATCH {HOOK}");
    assert_eq!(sent(&asked, &edit).len(), 1, "{asked:?}");

    // A verdict is taken once, and the alert shows it.
    let reply = app.review_case(settings, &reviewer, id, true, None).await;
    assert!(reply.unwrap().is_done);
    assert!(!sent(&discord.asked(), &edit).is_empty());
    let reply = app.review_case(settings, &reviewer, id, true, None).await;
    assert_eq!(reply.unwrap().text, "This case was already reviewed.");

    // When someone else deletes them, the proposal waits until the last one is gone.
    bench.empty().await;
    let id = bench
        .open(vec![message(STRONG, one), message(STRONG, two)])
        .await
        .case_id;
    let now = Timestamp::now().as_millisecond();
    let outside = async |channel: &str, message: &str| {
        let channel = channel.parse().unwrap();
        let message = message.parse().unwrap();
        app.note_outside_deletions(settings.id, channel, &[message], false, now)
            .await
            .unwrap();
        bench.action(id, Type::DeleteContent).await.status
    };

    assert_eq!(outside(CHANNEL, one).await, Status::Proposed);

    // Another channel's message with the same ID isn't the flagged one.
    assert_eq!(outside(ALERTS, two).await, Status::Proposed);
    assert_eq!(outside(CHANNEL, two).await, Status::Cancelled);

    // Nothing is posted where anyone could see it.
    bench.empty().await;
    cache.apply("CHANNEL_UPDATE", &channel(false)).unwrap();
    bench.open(vec![message(STRONG, one)]).await;
    discord.asked();

    bench.settle().await;
    let asked = discord.asked();
    let posts = sent(&asked, &format!("POST {HOOK}"));
    assert!(posts.iter().all(|post| !post.contains("flagged message")));
}

#[tokio::test]
async fn moderators_flag_and_move() {
    // It hears nothing that a flag comes from.
    let silent = json!({ "listens": { "sources": ["Plugin"] }, "levels": [] });
    let second = flow("second", silent);
    let apart = flow("apart", json!({ "case_subject": "signal" }));
    let bench = bench("detection_flags", json!([reviewed(), second, apart])).await;
    let app = &bench.scene.app;

    let settings = &bench.settings;
    let moderator = REVIEWER.parse().unwrap();
    let member = TARGET.parse().unwrap();
    let flag = |flow| {
        app.flag(
            settings,
            flow,
            moderator,
            member,
            None,
            Some("Look at this."),
        )
    };

    // A flag opens a case that waits, whatever the flow listens to and even below its levels.
    let FlagResult::Flagged { case_id, cases } = flag("second").await.unwrap() else {
        panic!("it wasn't flagged");
    };

    assert_eq!(cases.len(), 1);
    let case = bench.detail(case_id).await.case;
    assert_eq!((case.is_open(), &*case.flow_id), (true, "second"));
    assert!(matches!(flag("gone").await.unwrap(), FlagResult::NoFlow));

    // Only a case that gathers the same way can go to another flow, and only once.
    let move_to = |id, flow| app.move_case(settings, id, flow, moderator);
    let refused = move_to(case_id, "apart").await.unwrap();
    assert!(matches!(refused, MoveResult::Refused(_)), "{refused:?}");
    let refused = move_to(case_id, "gone").await.unwrap();
    assert!(matches!(refused, MoveResult::Refused(_)), "{refused:?}");
    let MoveResult::Moved { case_id: moved, .. } = move_to(case_id, "main").await.unwrap() else {
        panic!("it wasn't moved");
    };

    let left = bench.detail(case_id).await.case;
    assert_eq!(left.close_reason, Some(Reason::Routed));
    let arrived = bench.detail(moved).await.case;
    assert_eq!((arrived.is_open(), &*arrived.flow_id), (true, "main"));
    let closed = move_to(case_id, "main").await.unwrap();
    assert!(matches!(closed, MoveResult::AlreadyClosed));
    bench.finish().await;
}

#[tokio::test]
async fn one_busy_server_leaves_connections_to_others() {
    let mut bench = bench("detection_busy", json!([])).await;
    let spikes = json!({ "risk_analysis": { "channel_spike": { "enabled": true } } });
    bench.set(json!([reviewed()]), spikes).await;
    let app = &bench.scene.app;

    let mut holding = app.database.get().await.unwrap();
    let key = format!("detection:{GUILD}");
    holding
        .batch_execute(&format!(
            "BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('{key}', 0))"
        ))
        .await
        .unwrap();
    let submitting = join_all((0..20).map(|_| bench.submit(vec![signal(WEAK)])));

    let other = async {
        // Long enough for all of them to wait.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let free = timeout(Duration::from_secs(2), app.database.get()).await;
        holding.batch_execute("COMMIT").await.unwrap();
        assert!(free.is_ok(), "every connection was taken");
    };

    let (done, ()) = tokio::join!(submitting, other);
    assert!(done.iter().all(|done| done.signals[0].is_stored()));

    // A check finds the same with each message, which is sent once.
    bench.empty().await;
    let spike = "repaint.risk.channel_spike";
    let found = || {
        let subject = Subject {
            kind: SubjectKind::Channel,
            ..about(CHANNEL)
        };
        vec![NewSignal {
            idempotency_key: Some("risk:channel_spike".to_owned()),
            ..NewSignal::new(spike, subject, 1.0)
        }]
    };

    app.send_risks(&bench.settings, found()).await.unwrap();
    assert_eq!(bench.count("DetectionSignal").await, 1);
    bench.empty().await;
    app.send_risks(&bench.settings, found()).await.unwrap();
    assert_eq!(bench.count("DetectionSignal").await, 0);
}
