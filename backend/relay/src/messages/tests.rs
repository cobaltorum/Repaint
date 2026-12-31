//! Stored messages against a real PostgreSQL and Redis, in containers that remove themselves.
//! They need Docker.

use std::{
    process::Command,
    sync::OnceLock,
    time::{Duration, Instant},
};

use redis::aio::ConnectionManager;
use serde::{Serialize, de::DeserializeOwned};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

use super::*;
use crate::{
    messages::events::{first_id_at, parse_event},
    stream::StreamId,
};

const DAY_MS: i64 = 86_400_000;
/// Noon on 2026-12-20.
const NOON: i64 = 1_797_768_000_000;
const GUILD: &str = "400000000000000001";

/// Starts a container that stops and removes itself after ten minutes.
fn start_container(image: &str, port: u16, arguments: &[&str], command: &[&str]) -> String {
    let run = |arguments: &[&str]| {
        let output = Command::new("docker")
            .args(arguments)
            .output()
            .expect("Docker is installed");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    let publish = format!("127.0.0.1::{port}");
    let mut all = vec!["run", "-d", "--rm", "-p", &publish];
    all.extend(arguments);
    all.extend([image, "timeout", "600"]);
    all.extend(command);
    let id = run(&all);
    let address = run(&["port", &id, &port.to_string()]);
    address.lines().next().expect("the port is open").to_owned()
}

fn postgres() -> &'static str {
    static ADDRESS: OnceLock<String> = OnceLock::new();
    ADDRESS.get_or_init(|| {
        start_container(
            "postgres:17",
            5432,
            &["-e", "POSTGRES_PASSWORD=test"],
            &["docker-entrypoint.sh", "postgres"],
        )
    })
}

fn redis_server() -> &'static str {
    static ADDRESS: OnceLock<String> = OnceLock::new();
    ADDRESS.get_or_init(|| start_container("redis:8-alpine", 6379, &[], &["redis-server"]))
}

/// A database and namespace of one test's own.
struct Setup {
    settings: Settings,
    redis: ConnectionManager,
    namespace: String,
}

impl Setup {
    async fn new(name: &str) -> Self {
        let server = format!("postgres://postgres:test@{}", postgres());
        let client = redis::Client::open(format!("redis://{}", redis_server())).unwrap();
        let started = Instant::now();
        // The first start of PostgreSQL's container restarts it once, so this tries a while.
        loop {
            let mut database = Database::new(format!("{server}/postgres"));
            let created = async {
                let connection = database.connection().await?;
                diesel_async::SimpleAsyncConnection::batch_execute(
                    connection,
                    &format!("CREATE DATABASE {name}"),
                )
                .await?;
                Ok::<(), DatabaseError>(())
            };
            match created.await {
                Ok(()) => break,
                Err(DatabaseError(error)) if error.contains("already exists") => break,
                Err(error) => assert!(started.elapsed().as_secs() < 60, "{error:?}"),
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }

        Self {
            settings: Settings {
                database_url: format!("{server}/{name}"),
                options: Options {
                    batch_size: 100,
                    capacity: 1_000,
                    patience: Duration::from_millis(300),
                },
            },
            redis: client.get_connection_manager().await.unwrap(),
            namespace: name.to_owned(),
        }
    }

    async fn start(&self) -> Relay {
        let messages = start(&self.settings, &self.redis, &self.namespace, 1)
            .await
            .unwrap();
        let (client, server) = tokio::io::duplex(1 << 20);
        tokio::spawn(requests::serve(Box::new(server), messages.context.clone()));
        Relay {
            messages,
            client,
            redis: self.redis.clone(),
            key: stream_key(&self.namespace, 0),
        }
    }
}

struct Relay {
    messages: Messages,
    client: DuplexStream,
    redis: ConnectionManager,
    key: String,
}

impl Relay {
    /// Adds an event to the stream without telling the queue.
    async fn publish(&mut self, kind: &str, payload: &serde_json::Value) -> StreamId {
        let entry = serde_json::json!({
            "version": 1, "kind": "dispatch", "shardId": 0, "epoch": "e", "sequence": 1,
            "packet": { "op": 0, "t": kind, "s": 1, "d": payload }
        });
        let id: String = redis::cmd("XADD")
            .arg(&self.key)
            .arg("*")
            .arg("data")
            .arg(entry.to_string())
            .query_async(&mut self.redis)
            .await
            .unwrap();
        StreamId::parse(&id).unwrap()
    }

    /// Does what the Discord half does with an event.
    async fn receive(&mut self, kind: &str, payload: serde_json::Value) {
        let id = self.publish(kind, &payload).await;
        let event = parse_event(kind, &payload.to_string()).unwrap();
        self.messages.saves[0].push(id, event);
    }

    async fn send(&mut self, opcode: u8, request: impl Serialize) {
        let payload = rmp_serde::to_vec(&request).unwrap();
        self.client
            .write_u32(payload.len() as u32 + 5)
            .await
            .unwrap();
        self.client.write_u8(opcode).await.unwrap();
        self.client.write_u32(7).await.unwrap();
        self.client.write_all(&payload).await.unwrap();
    }

    async fn reply(&mut self) -> (u8, Vec<u8>) {
        let size = self.client.read_u32().await.unwrap() as usize;
        let mut frame = vec![0; size];
        self.client.read_exact(&mut frame).await.unwrap();
        (frame[0], frame.split_off(5))
    }

    async fn ask<Answer: DeserializeOwned>(
        &mut self,
        opcode: u8,
        request: impl Serialize,
    ) -> Answer {
        self.send(opcode, request).await;
        let (replied, payload) = self.reply().await;
        assert_eq!(
            replied,
            opcode + 128,
            "{:?}",
            rmp_serde::from_slice::<(u16, String)>(&payload)
        );
        rmp_serde::from_slice(&payload).unwrap()
    }

    async fn get(&mut self, ids: &[i64]) -> Vec<serde_json::Value> {
        let ids: Vec<String> = ids.iter().map(i64::to_string).collect();
        self.ask(3, (GUILD, ids)).await
    }

    async fn usage(&mut self) -> serde_json::Value {
        let usage: serde_json::Value = self.ask(9, ([GUILD],)).await;
        usage[GUILD].clone()
    }

    /// Stops the queue, as shutting down does, once it has saved everything.
    async fn stop(self) {
        let Messages {
            saves,
            shards,
            context,
        } = self.messages;
        drop((saves, context, self.client));
        for shard in shards {
            shard.await.unwrap();
        }
    }
}

fn message(id: i64, author: &str, content: &str) -> serde_json::Value {
    serde_json::json!({
        "id": id.to_string(), "guild_id": GUILD, "channel_id": "20",
        "author": { "id": author }, "content": content
    })
}

fn ids(messages: &[serde_json::Value]) -> Vec<i64> {
    messages
        .iter()
        .map(|message| message["id"].as_str().unwrap().parse().unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn finds_a_message_right_after_it_arrives() {
    let mut relay = Setup::new("arrives").await.start().await;
    let first = first_id_at(NOON);

    for index in 0..500 {
        let payload = message(first + index, "7", "hel\0lo");
        relay.receive("MESSAGE_CREATE", payload).await;
        // Every one is asked for at once, while saving the ones before may still go on.
        if index % 50 == 0 {
            let found = relay.get(&[first + index]).await;
            assert_eq!(found.len(), 1, "message {index}");
            assert_eq!(found[0]["content"], "hello");
            assert_eq!(found[0]["created_at"], NOON);
            assert_eq!(found[0]["format"], 1);
        }
    }

    // 96 bytes each, three empty lists, and five letters.
    assert_eq!(relay.usage().await["bytes"], 500 * (96 + 6 + 5));

    let deleted =
        serde_json::json!({ "id": first.to_string(), "channel_id": "20", "guild_id": GUILD });
    relay.receive("MESSAGE_DELETE", deleted).await;
    assert_eq!(relay.get(&[first]).await[0]["deleted"], true);

    // Another server's messages are never found.
    let other: Vec<serde_json::Value> = relay
        .ask(3, ("400000000000000002", [first.to_string()]))
        .await;
    assert!(other.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn edits_searches_and_inserts() {
    let mut relay = Setup::new("searches").await.start().await;
    let first = first_id_at(NOON);
    for index in 0..10 {
        let author = if index % 2 == 0 { "7" } else { "8" };
        // One day apart, so searches go across days.
        let id = first_id_at(NOON - index * DAY_MS);
        relay
            .receive("MESSAGE_CREATE", message(id, author, "hi"))
            .await;
    }

    let _: () = relay.ask(6, (GUILD, first.to_string(), "longer")).await;
    assert_eq!(relay.get(&[first]).await[0]["content"], "longer");
    assert_eq!(relay.usage().await["bytes"], 10 * (96 + 6 + 2) + 4);
    let _: () = relay.ask(7, (GUILD, [first.to_string()])).await;

    let none: Option<String> = None;
    let day = |days: i64| first_id_at(NOON - days * DAY_MS);
    // Deleted ones are found by author, but not in a channel.
    let found: Vec<serde_json::Value> = relay
        .ask(5, (GUILD, ["7", "8"], [""; 0], &none, &none, 3))
        .await;
    assert_eq!(ids(&found), [day(0), day(1), day(2)]);
    let found: Vec<serde_json::Value> = relay
        .ask(
            5,
            (
                GUILD,
                ["7"],
                ["20"],
                Some(day(2).to_string()),
                Some(day(6).to_string()),
                9,
            ),
        )
        .await;
    assert_eq!(ids(&found), [day(4)]);
    let found: Vec<serde_json::Value> = relay
        .ask(13, (GUILD, "20", &none, &none, i64::MAX.to_string(), 2))
        .await;
    assert_eq!(ids(&found), [day(1), day(2)]);
    let found: Vec<serde_json::Value> = relay
        .ask(
            13,
            (
                GUILD,
                "20",
                Some("8"),
                Some(day(7).to_string()),
                day(1).to_string(),
                9,
            ),
        )
        .await;
    assert_eq!(ids(&found), [day(7), day(5), day(3)]);
    let found: Vec<serde_json::Value> = relay.ask(4, (GUILD, "20", "7", 2)).await;
    assert_eq!(ids(&found), [day(2), day(4)]);

    let new = |id: i64| {
        (
            id.to_string(),
            GUILD,
            "9",
            "20",
            &none,
            NOON,
            &none,
            "[]",
            "[]",
            "[]",
            Some("x"),
            false,
        )
    };
    let inserted: usize = relay.ask(2, ([new(first), new(first + 1)],)).await;
    assert_eq!(inserted, 1);
    assert_eq!(relay.get(&[first + 1]).await[0]["format"], 0);

    relay
        .send(5, (GUILD, [""; 0], [""; 0], &none, &none, 3))
        .await;
    let (opcode, payload) = relay.reply().await;
    let (code, _): (u16, String) = rmp_serde::from_slice(&payload).unwrap();
    assert_eq!((opcode, code), (255, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn removes_old_messages_and_keeps_usage_right() {
    let mut relay = Setup::new("removes").await.start().await;
    let other = "400000000000000002";
    for index in 0..40 {
        let id = first_id_at(NOON - index * DAY_MS / 2);
        relay
            .receive("MESSAGE_CREATE", message(id, "7", "hi"))
            .await;
        let mut payload = message(id + 1, "7", "hi");
        payload["guild_id"] = other.into();
        relay.receive("MESSAGE_CREATE", payload).await;
    }
    relay.get(&[1]).await;

    // Everyone keeps 14 days, and one server only 7. A message sent exactly then goes too.
    let passes = [
        (NOON - 7 * DAY_MS, vec![other]),
        (NOON - 14 * DAY_MS, vec![]),
    ];
    let removed: usize = relay.ask(8, ([0], passes)).await;
    assert_eq!(removed, 26 + 12);
    let usage = relay.usage().await;
    assert_eq!(usage["bytes"], 14 * 104);
    assert_eq!(usage["oldestCreatedAt"], NOON - 13 * DAY_MS / 2);
    let usage: serde_json::Value = relay.ask(9, ([other],)).await;
    assert_eq!(usage[other]["bytes"], 28 * 104);

    // A removed day can be used again.
    let id = first_id_at(NOON - 19 * DAY_MS);
    relay
        .receive("MESSAGE_CREATE", message(id, "7", "hi"))
        .await;
    assert_eq!(relay.get(&[id]).await.len(), 1);

    let none: Option<i64> = None;
    let result: serde_json::Value = relay.ask(10, (GUILD, 10 * 104, none, false)).await;
    // Whole chunks go at once, so this small server loses everything.
    assert_eq!(result["deletedCount"], 15);
    assert_eq!(result["isTargetReached"], true);
    assert_eq!(result["remainingBytes"], 0);
    assert_eq!(relay.usage().await["cleanupCutoff"], NOON);
}

#[tokio::test(flavor = "multi_thread")]
async fn stops_storing_for_a_full_server() {
    let setup = Setup::new("fills").await;
    let mut relay = setup.start().await;
    let first = first_id_at(NOON);
    relay
        .receive("MESSAGE_CREATE", message(first, "7", "hi"))
        .await;
    let _: () = relay.ask(11, (GUILD, true, NOON)).await;
    relay
        .receive("MESSAGE_CREATE", message(first + 1, "7", "hi"))
        .await;
    assert_eq!(relay.get(&[first, first + 1]).await.len(), 1);
    relay.stop().await;

    // It's still full after a restart, and still offered for checking.
    let mut relay = setup.start().await;
    relay
        .receive("MESSAGE_CREATE", message(first + 2, "7", "hi"))
        .await;
    assert!(relay.get(&[first + 2]).await.is_empty());
    for _ in 0..2 {
        let active: Vec<String> = relay.ask(12, ([0],)).await;
        assert_eq!(active, [GUILD]);
    }
    let _: () = relay.ask(11, (GUILD, false, NOON + 5)).await;
    let usage = relay.usage().await;
    assert_eq!(
        (&usage["fullSince"], &usage["fullUntil"]),
        (&NOON.into(), &(NOON + 5).into())
    );
    relay
        .receive("MESSAGE_CREATE", message(first + 3, "7", "hi"))
        .await;
    assert_eq!(relay.get(&[first + 3]).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn catches_up_from_the_stream() {
    let setup = Setup::new("catches").await;
    let first = first_id_at(NOON);
    let mut relay = setup.start().await;
    relay
        .receive("MESSAGE_CREATE", message(first, "7", "hi"))
        .await;

    // Some that never reached the queue, as when it's full. The next one makes up for them.
    let mut id = StreamId::default();
    for index in 1..=250 {
        id = relay
            .publish("MESSAGE_CREATE", &message(first + index, "7", "hi"))
            .await;
    }
    relay.messages.saves[0].skip_to(id);
    relay
        .receive("MESSAGE_CREATE", message(first + 251, "7", "hi"))
        .await;
    let all: Vec<i64> = (first..=first + 251).collect();
    assert_eq!(relay.get(&all).await.len(), 252);

    // Some that arrived while the relay was down.
    let (mut redis, key) = (relay.redis.clone(), relay.key.clone());
    relay.stop().await;
    let entry = serde_json::json!({
        "kind": "dispatch",
        "packet": { "t": "MESSAGE_CREATE", "d": message(first + 252, "7", "hi") }
    });
    for data in [entry.to_string(), "not JSON".to_owned()] {
        let _: String = redis::cmd("XADD")
            .arg(&key)
            .arg("*")
            .arg("data")
            .arg(data)
            .query_async(&mut redis)
            .await
            .unwrap();
    }
    let mut relay = setup.start().await;
    assert_eq!(relay.get(&[first + 252]).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn saves_everything_after_the_database_comes_back() {
    let setup = Setup::new("comes_back").await;
    let mut relay = setup.start().await;
    let first = first_id_at(NOON);
    relay
        .receive("MESSAGE_CREATE", message(first, "7", "hi"))
        .await;
    assert_eq!(relay.get(&[first]).await.len(), 1);

    let mut admin = Database::new(
        setup
            .settings
            .database_url
            .replace("/comes_back", "/postgres"),
    );
    let run = async |admin: &mut Database, sql: &str| {
        let connection = admin.connection().await.unwrap();
        diesel_async::SimpleAsyncConnection::batch_execute(connection, sql)
            .await
            .unwrap();
    };
    run(
        &mut admin,
        "ALTER DATABASE comes_back ALLOW_CONNECTIONS false",
    )
    .await;
    run(
        &mut admin,
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'comes_back'",
    )
    .await;

    for index in 1..=20 {
        relay
            .receive("MESSAGE_CREATE", message(first + index, "7", "hi"))
            .await;
    }
    // Requests don't hang while it's away.
    let asked = Instant::now();
    relay.send(3, (GUILD, [first.to_string()])).await;
    assert_eq!(relay.reply().await.0, 255);
    assert!(asked.elapsed() < Duration::from_secs(5));

    run(
        &mut admin,
        "ALTER DATABASE comes_back ALLOW_CONNECTIONS true",
    )
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let all: Vec<i64> = (first..=first + 20).collect();
    assert_eq!(relay.get(&all).await.len(), 21);
}

/// How it does with a million messages stored. Run with
/// `cargo test --release -p repaint-relay -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "it takes a minute and only prints numbers"]
async fn measures_a_busy_server() {
    let mut relay = Setup::new("busy").await.start().await;
    let text = "a message of about the length people write in chat, give or take a few words";
    let start = first_id_at(NOON - 13 * DAY_MS);
    let step = (first_id_at(NOON) - start) / 1_000_000;

    let started = Instant::now();
    for chunk in 0..100 {
        let messages: Vec<_> = (0..10_000)
            .map(|index| {
                let number = chunk * 10_000 + index;
                let author = (number % 5_000 + 1).to_string();
                let channel = (number % 200 + 1).to_string();
                let none: Option<String> = None;
                let id = (start + number * step).to_string();
                (
                    id,
                    GUILD,
                    author,
                    channel,
                    none.clone(),
                    NOON,
                    none,
                    "[]",
                    "[]",
                    "[]",
                    Some(text),
                    false,
                )
            })
            .collect();
        let _: usize = relay.ask(2, (messages,)).await;
    }
    println!("stored a million in {:?}", started.elapsed());

    let first = first_id_at(NOON);
    let mut slowest = [Duration::ZERO; 4];
    let started = Instant::now();
    for index in 0..60_000 {
        let mut payload = message(first + index, &(index % 5_000 + 1).to_string(), text);
        payload["channel_id"] = (index % 200 + 1).to_string().into();
        let id = StreamId {
            milliseconds: NOON as u64 + index as u64,
            sequence: 0,
        };
        let event = parse_event("MESSAGE_CREATE", &payload.to_string()).unwrap();
        while relay.messages.context.shards[0].is_busy() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        relay.messages.saves[0].push(id, event);

        if index % 1_000 == 0 {
            let none: Option<String> = None;
            for (kind, slowest) in slowest.iter_mut().enumerate() {
                let asked = Instant::now();
                match kind {
                    0 => assert_eq!(relay.get(&[first + index]).await.len(), 1),
                    1 => {
                        let _: Vec<serde_json::Value> =
                            relay.ask(4, (GUILD, "20", "20", 100)).await;
                    }
                    2 => {
                        let search = (GUILD, ["1", "2", "3"], [""; 0], &none, &none, 100);
                        let _: Vec<serde_json::Value> = relay.ask(5, search).await;
                    }
                    _ => drop(relay.usage().await),
                }
                *slowest = asked.elapsed().max(*slowest);
            }
        }
    }
    relay.get(&[first]).await;
    println!("60,000 live ones in {:?}", started.elapsed());
    println!("slowest get, recent, search, usage: {slowest:?}");

    let started = Instant::now();
    let no_guilds: Vec<String> = Vec::new();
    let removed: usize = relay.ask(8, ([0], [(NOON - 7 * DAY_MS, no_guilds)])).await;
    println!("expired {removed} in {:?}", started.elapsed());
}
