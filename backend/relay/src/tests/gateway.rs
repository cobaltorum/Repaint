//! The Discord half against a pretend Discord and a real Redis.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use redis::AsyncCommands;
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinSet,
    time::timeout,
};
use tokio_websockets::{CloseCode, Message, ServerBuilder, WebSocketStream};
use twilight_gateway::queue::InMemoryQueue;

use super::messages::Setup;
use crate::{
    gateway::{
        REQUEST_FAILED,
        owned::{self, Owned},
        *,
    },
    messages::{Context, Messages},
};

const GUILD: &str = "400000000000000001";
const PATIENCE: Duration = Duration::from_secs(30);

/// A pretend Discord that a test plays by hand.
struct Discord {
    listener: TcpListener,
}

/// One connection a shard opened.
struct Socket {
    stream: WebSocketStream<TcpStream>,
}

impl Discord {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        Self { listener }
    }

    fn url(&self) -> String {
        format!("ws://{}", self.listener.local_addr().unwrap())
    }

    /// Waits for a shard to connect, greets it, and gets how it introduces itself.
    async fn connection(&self) -> (Socket, Value) {
        let (stream, _) = timeout(PATIENCE, self.listener.accept())
            .await
            .expect("the shard connects")
            .unwrap();
        let (_, stream) = ServerBuilder::new().accept(stream).await.unwrap();
        let mut socket = Socket { stream };
        socket
            .send(json!({ "t": null, "s": null, "op": 10, "d": { "heartbeat_interval": 600_000 } }))
            .await;
        let introduction = socket.receive().await;

        (socket, introduction)
    }

    fn ready(&self, session: &str) -> Value {
        json!({
            "user": { "id": "99" }, "session_id": session, "resume_gateway_url": self.url()
        })
    }
}

impl Socket {
    async fn send(&mut self, payload: Value) {
        self.stream
            .send(Message::text(payload.to_string()))
            .await
            .unwrap();
    }

    async fn dispatch(&mut self, sequence: u64, kind: &str, data: Value) {
        self.send(json!({ "t": kind, "s": sequence, "op": 0, "d": data }))
            .await;
    }

    async fn message(&mut self, sequence: u64) {
        let data = json!({
            "id": (1_000 + sequence).to_string(), "guild_id": GUILD, "channel_id": "20",
            "author": { "id": "7" }, "content": "hi"
        });
        self.dispatch(sequence, "MESSAGE_CREATE", data).await;
    }

    /// Gets the next thing the shard sends, besides heartbeats.
    async fn receive(&mut self) -> Value {
        loop {
            let message = timeout(PATIENCE, self.stream.next())
                .await
                .expect("the shard sends something")
                .expect("the shard is connected")
                .unwrap();
            if let Some(text) = message.as_text() {
                let payload: Value = serde_json::from_str(text).unwrap();
                if payload["op"] != 1 {
                    return payload;
                }
            }
        }
    }

    /// Gets the code the shard closes the connection with.
    async fn closed(&mut self) -> u16 {
        loop {
            let message = timeout(PATIENCE, self.stream.next())
                .await
                .expect("the shard closes the connection")
                .expect("the shard says goodbye")
                .unwrap();
            if let Some((code, _)) = message.as_close() {
                let code = code.into();
                // Reading on sends the answer to the goodbye.
                while let Some(Ok(_)) = self.stream.next().await {}
                return code;
            }
        }
    }
}

struct Relay {
    shards: JoinSet<Result<(), String>>,
    stop: watch::Sender<bool>,
    // The message half has to stay alive while the shards run.
    _context: Context,
}

impl Relay {
    async fn start(setup: &Setup, discord: &Discord) -> Self {
        let Messages { saves, context, .. } =
            crate::messages::start(&setup.settings, &setup.redis, &setup.namespace, 1)
                .await
                .unwrap();
        let (stop, stopping) = watch::channel(false);
        let gateway = Gateway {
            token: "token".to_owned(),
            namespace: setup.namespace.clone(),
            shard_count: 1,
            client: setup.client.clone(),
            redis: setup.redis.clone(),
            queue: InMemoryQueue::new(0, 1_000, Duration::from_secs(60), 1_000),
            statuses: None,
            url: Some(discord.url()),
        };

        Self {
            shards: gateway.start(saves, &stopping),
            stop,
            _context: context,
        }
    }

    async fn ended(&mut self) -> Result<(), String> {
        let ended = timeout(PATIENCE, self.shards.join_next()).await;
        ended.expect("the shard stops").unwrap().unwrap()
    }
}

/// Waits for the stream to hold a number of entries, and reads them.
async fn entries(setup: &Setup, count: usize) -> Vec<Value> {
    let key = stream_key(setup);
    for _ in 0..300 {
        let length: usize = setup.redis.clone().xlen(&key).await.unwrap();
        if length >= count {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let entries: Vec<(String, Vec<String>)> = redis::cmd("XRANGE")
        .arg(&key)
        .arg("-")
        .arg("+")
        .query_async(&mut setup.redis.clone())
        .await
        .unwrap();

    assert_eq!(entries.len(), count);

    entries
        .iter()
        .map(|(_, fields)| serde_json::from_str(&fields[1]).unwrap())
        .collect()
}

fn stream_key(setup: &Setup) -> String {
    repaint_service::stream::stream_key(&setup.namespace, 0)
}

fn sequences(entries: &[Value]) -> Vec<u64> {
    entries
        .iter()
        .map(|entry| entry["sequence"].as_u64().unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn publishes_and_resumes_after_a_restart() {
    let setup = Setup::new("resumes").await;
    let discord = Discord::new().await;
    let mut relay = Relay::start(&setup, &discord).await;

    let (mut socket, identify) = discord.connection().await;
    assert_eq!(identify["op"], 2);
    assert_eq!(identify["d"]["intents"], INTENTS.bits());
    socket.dispatch(1, "READY", discord.ready("first")).await;
    socket.message(2).await;

    let published = entries(&setup, 2).await;
    let epoch = published[0]["epoch"].as_str().unwrap().to_owned();
    assert_eq!(
        published[1],
        json!({
            "version": 1, "kind": "dispatch", "shardId": 0, "epoch": epoch, "sequence": 2,
            "packet": { "t": "MESSAGE_CREATE", "s": 2, "op": 0, "d": published[1]["packet"]["d"] }
        })
    );

    // The record the core starts from names the READY's own entry.
    let session: String = setup
        .redis
        .clone()
        .get("resumes:{shard:0}:session")
        .await
        .unwrap();

    let session: Value = serde_json::from_str(&session).unwrap();
    assert_eq!(session["epoch"], epoch);
    assert_eq!(
        (&session["sequence"], &session["shardCount"]),
        (&1.into(), &1.into())
    );

    // Discord asks for a reconnect: the session goes on.
    socket
        .send(json!({ "op": 7, "d": null, "s": null, "t": null }))
        .await;
    assert_eq!(socket.closed().await, 4000);
    drop(socket);

    let (mut socket, resume) = discord.connection().await;
    assert_eq!(resume["op"], 6);
    assert_eq!(
        (&resume["d"]["session_id"], &resume["d"]["seq"]),
        (&"first".into(), &2.into())
    );
    socket.message(3).await;
    socket.dispatch(4, "RESUMED", json!({})).await;
    assert_eq!(sequences(&entries(&setup, 4).await), [1, 2, 3, 4]);

    // A restart: the same session goes on, and what's sent again isn't published twice.
    relay.stop.send_replace(true);
    assert_eq!(socket.closed().await, 4000);
    drop(socket);

    assert_eq!(relay.ended().await, Ok(()));
    let mut relay = Relay::start(&setup, &discord).await;
    let (mut socket, resume) = discord.connection().await;
    assert_eq!((&resume["op"], &resume["d"]["seq"]), (&6.into(), &4.into()));
    socket.message(4).await;
    socket.message(5).await;
    socket.dispatch(6, "RESUMED", json!({})).await;

    let published = entries(&setup, 6).await;
    assert_eq!(sequences(&published), [1, 2, 3, 4, 5, 6]);
    assert!(published.iter().all(|entry| entry["epoch"] == *epoch));

    // Discord won't go on with it: a new session starts.
    socket
        .send(json!({ "op": 9, "d": false, "s": null, "t": null }))
        .await;
    assert_eq!(socket.closed().await, 1000);
    drop(socket);

    let (mut socket, identify) = discord.connection().await;
    assert_eq!(identify["op"], 2);
    socket.dispatch(1, "READY", discord.ready("second")).await;
    let published = entries(&setup, 7).await;
    assert_ne!(published[6]["epoch"], *epoch);

    // Discord refuses the token: the shard can't go on.
    let refused = CloseCode::try_from(4004).unwrap();
    socket
        .stream
        .send(Message::close(Some(refused), ""))
        .await
        .unwrap();
    assert!(
        relay
            .ended()
            .await
            .unwrap_err()
            .contains("can't connect again")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_requests_and_announces_what_happens() {
    let setup = Setup::new("requests").await;
    let discord = Discord::new().await;
    let id = "0b0e2c50-9d3c-4c55-8a5e-0f5a3a1f0c11";
    let reply = format!("requests:reply:{id}");
    let events = "requests:{shard:0}:events";

    let control = "requests:{shard:0}:control";
    let mut listener = setup.client.get_async_pubsub().await.unwrap();
    listener.subscribe(&[reply.as_str(), events]).await.unwrap();
    let mut heard = listener.into_on_message();
    let mut next = async |wanted: &str| loop {
        let message = timeout(PATIENCE, heard.next())
            .await
            .unwrap_or_else(|_| panic!("{wanted} is announced"))
            .unwrap();
        let frame: Value = serde_json::from_slice(message.get_payload_bytes()).unwrap();
        let kind = frame["event"]["type"].as_str().or(frame["kind"].as_str());

        if kind.unwrap_or("reply") == wanted {
            return frame;
        }
    };

    let _relay = Relay::start(&setup, &discord).await;
    let (mut socket, _) = discord.connection().await;
    next("GATEWAY_SYNC_START").await;
    next("GATEWAY_CONNECT").await;

    let ask = async |more: Value| {
        let mut request = json!({ "id": id, "reply": reply, "shardId": 0 });
        request
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());

        // The shard may still be subscribing.
        while setup
            .redis
            .clone()
            .publish::<_, _, usize>(control, request.to_string())
            .await
            .unwrap()
            == 0
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };

    let command = json!({ "op": 8, "d": { "guild_id": GUILD, "query": "", "limit": 0 } });

    // Nobody can send anything before the shard is ready.
    ask(json!({ "op": "send", "payload": command })).await;
    assert_eq!(next("reply").await["error"], REQUEST_FAILED);

    socket.dispatch(1, "READY", discord.ready("first")).await;
    let frame = next("SHARD_READY").await;
    assert_eq!(
        frame,
        json!({ "version": 1, "kind": "lifecycle", "event": { "type": "SHARD_READY", "shardId": 0 } })
    );
    next("GATEWAY_SYNC_COMPLETE").await;
    ask(json!({ "op": "send", "payload": command })).await;

    assert_eq!(next("reply").await, json!({ "id": id }));
    assert_eq!(socket.receive().await, command);
    let heartbeat = next("heartbeat").await;
    assert_eq!(
        (&heartbeat["sequence"], &heartbeat["shardId"]),
        (&1.into(), &0.into())
    );

    let epoch = entries(&setup, 1).await[0]["epoch"].clone();
    ask(json!({ "op": "reconnect", "epoch": "another" })).await;
    assert_eq!(next("reply").await, json!({ "id": id }));
    ask(json!({ "op": "reconnect", "epoch": epoch })).await;

    let frame = next("GATEWAY_DISCONNECT").await;
    assert_eq!(frame["event"]["closeCode"], 1000);
    assert_eq!(frame["event"]["recovery"], "identify");
    assert_eq!(next("reply").await, json!({ "id": id }));
    assert_eq!(socket.closed().await, 1000);
    drop(socket);

    let (mut socket, identify) = discord.connection().await;
    assert_eq!(identify["op"], 2);
    socket.dispatch(1, "READY", discord.ready("second")).await;
    entries(&setup, 2).await;

    // A hole in what Discord sends can't be filled, so a new session starts then too.
    socket.message(5).await;
    assert_eq!(socket.closed().await, 1000);
    drop(socket);

    assert_eq!(discord.connection().await.1["op"], 2);
    entries(&setup, 2).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn stops_when_another_relay_has_the_shard() {
    let setup = Setup::new("taken").await;
    let discord = Discord::new().await;
    let owner = "taken:{shard:0}:owner";
    let mut redis = setup.redis.clone();

    let mut relay = Relay::start(&setup, &discord).await;
    let (mut socket, _) = discord.connection().await;
    socket.dispatch(1, "READY", discord.ready("first")).await;
    entries(&setup, 1).await;

    // The lease ran out, as when Redis was away, but nobody else took it.
    let _: () = redis.del(owner).await.unwrap();
    socket.message(2).await;
    entries(&setup, 2).await;

    let _: () = redis.set(owner, "another").await.unwrap();
    socket.message(3).await;
    assert!(relay.ended().await.unwrap_err().contains("took over"));
    entries(&setup, 2).await;
    let kept: String = redis.get(owner).await.unwrap();
    assert_eq!(kept, "another");
}

#[tokio::test(flavor = "multi_thread")]
async fn adding_a_dispatch_twice_does_nothing() {
    let setup = Setup::new("twice").await;
    let mut owned = Owned::new(setup.redis.clone(), &setup.namespace, 0);
    owned.take().await.unwrap();
    let dispatch = |epoch: &str, sequence, starts: bool| owned::Dispatch {
        epoch: epoch.to_owned(),
        sequence,
        previous: sequence - 1,
        frame: "{}".to_owned(),
        session: starts.then(|| owned::NewSession {
            id: "session".to_owned(),
            url: "wss://example.com".to_owned(),
        }),
    };

    let batch = [dispatch("a", 1, true), dispatch("a", 2, false)];
    let first = owned.append(&batch, 1, 5).await.unwrap();
    let owned::Appended::Added(newest) = first[1] else {
        panic!("it wasn't added");
    };

    let again = owned.append(&batch, 1, 5).await.unwrap();
    assert_eq!(
        again,
        [owned::Appended::Had(newest), owned::Appended::Had(newest)]
    );

    let gap = owned.append(&[dispatch("a", 4, false)], 1, 5).await;
    assert_eq!(gap, Err(owned::WriteError::Gap));
    let unknown = owned.append(&[dispatch("b", 3, false)], 1, 5).await;
    assert_eq!(unknown, Err(owned::WriteError::Gap));
    assert_eq!(entries_raw(&setup).await, 2);
}

async fn entries_raw(setup: &Setup) -> usize {
    setup.redis.clone().xlen(stream_key(setup)).await.unwrap()
}
