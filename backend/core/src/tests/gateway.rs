//! Reading events from a real Redis, in a container that removes itself. They need Docker.

use std::{sync::Arc, time::Duration};

use futures_util::StreamExt;
use redis::{AsyncCommands, aio::MultiplexedConnection};
use repaint_service::testing::redis_server;
use serde_json::{Value, json};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
    time::{sleep, timeout},
};

use crate::lib::{
    cache::{Cache, Change},
    gateway::{Pulse, *},
    utils::ChannelId,
};

const GUILD: &str = "400000000000000001";
const PATIENCE: Duration = Duration::from_secs(20);

/// A relay that a test plays by hand, and the core that reads from it.
struct Setup {
    client: redis::Client,
    redis: MultiplexedConnection,
    settings: Settings,
    epoch: String,
    sequence: u64,
}

struct Core {
    cache: Arc<Cache>,
    events: mpsc::Receiver<Event>,
    stop: watch::Sender<bool>,
    shards: JoinSet<()>,
}

impl Setup {
    /// Uses a namespace of the test's own.
    async fn new(namespace: &str) -> Self {
        let redis_url = format!("redis://{}", redis_server());
        let client = redis::Client::open(redis_url.as_str()).unwrap();

        // It may still be starting.
        let mut attempts = 0;
        let redis = loop {
            match client.get_multiplexed_async_connection().await {
                Ok(redis) => break redis,
                Err(error) if attempts == 100 => panic!("Redis doesn't start: {error}"),
                Err(_) => attempts += 1,
            }
            sleep(Duration::from_millis(100)).await;
        };

        Self {
            redis,
            client,
            settings: Settings {
                redis_url,
                namespace: namespace.to_owned(),
                shard_count: 1,
            },
            epoch: String::new(),
            sequence: 0,
        }
    }

    fn key(&self, suffix: &str) -> String {
        format!("{}:{{shard:0}}:{suffix}", self.settings.namespace)
    }

    async fn publish(&mut self, kind: &str, data: Value) -> String {
        self.sequence += 1;
        let frame = json!({
            "version": 1, "kind": "dispatch", "shardId": 0, "epoch": self.epoch,
            "sequence": self.sequence,
            "packet": { "op": 0, "t": kind, "s": self.sequence, "d": data }
        });
        let key = self.key("stream");

        self.redis
            .xadd(key, "*", &[("data", frame.to_string())])
            .await
            .unwrap()
    }

    /// Starts a session with one server.
    async fn begin(&mut self, epoch: &str) {
        self.epoch = epoch.to_owned();
        self.sequence = 0;
        let ready = json!({
            "user": { "id": "99", "username": "repaint" }, "application": { "id": "98" }
        });
        let entry = self.publish("READY", ready).await;
        let record = json!({
            "version": 1, "shardId": 0, "shardCount": 1, "epoch": epoch, "sequence": 1,
            "streamId": entry
        });

        let key = self.key("session");
        let () = self.redis.set(key, record.to_string()).await.unwrap();
        self.publish(
            "GUILD_CREATE",
            json!({
                "id": GUILD, "name": "A server", "owner_id": "1", "roles": [], "channels": []
            }),
        )
        .await;
    }

    async fn channel(&mut self, id: u64) {
        let data = json!({
            "id": id.to_string(), "type": 0, "guild_id": GUILD, "name": "a channel"
        });
        self.publish("CHANNEL_CREATE", data).await;
    }

    fn start(&self) -> Core {
        let cache = Arc::new(Cache::new());
        let (stop, stopping) = watch::channel(false);
        let (sender, events) = mpsc::channel(10);

        Core {
            shards: start(&self.client, &self.settings, &cache, &sender, &stopping),
            cache,
            events,
            stop,
        }
    }
}

impl Core {
    /// Gets the channel that the next event is about.
    async fn next_channel(&mut self) -> ChannelId {
        let next = async {
            loop {
                let event = self.events.recv().await.unwrap();
                if &*event.kind != CAUGHT_UP {
                    break event;
                }
            }
        };

        let event = timeout(PATIENCE, next).await.expect("an event arrives");
        match event.change {
            Change::Channel(changed) => changed.after.unwrap().id,
            other => panic!("{} changed {other:?}", event.kind),
        }
    }

    async fn wait_for_channels(&self, count: usize) {
        let waiting = async {
            while self.cache.counts().channels != count {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        timeout(PATIENCE, waiting).await.expect("the cache fills");
    }

    async fn stop(mut self) {
        self.stop.send(true).unwrap();
        while self.shards.join_next().await.is_some() {}
    }
}

#[tokio::test]
async fn hears_how_long_discord_takes() {
    let mut setup = Setup::new("pulse").await;
    let pulse = Arc::new(Pulse::default());
    assert_eq!(pulse.latency(), 0.0);
    let watching = tokio::spawn({
        let pulse = Arc::clone(&pulse);
        let client = setup.client.clone();
        async move { pulse.watch(&client, "pulse", 2).await }
    });

    let hearing = async {
        while pulse.latency() != 60.0 {
            for (shard_id, latency) in [(0, 40.0), (1, 80.0), (7, 900.0)] {
                let heartbeat = json!({
                    "version": 1, "kind": "heartbeat", "shardId": shard_id, "epoch": "e",
                    "sequence": 1, "latency": latency
                });
                let channel = format!("pulse:{{shard:{}}}:events", shard_id % 2);
                let sent = setup.redis.publish(channel, heartbeat.to_string()).await;
                let () = sent.unwrap();
            }

            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };

    timeout(PATIENCE, hearing)
        .await
        .expect("heartbeats are heard");
    watching.abort();
}

#[tokio::test]
async fn goes_on_after_a_restart_without_handling_what_it_missed() {
    let mut setup = Setup::new("restart").await;
    setup.begin("first").await;
    setup.channel(1).await;

    // Everything before the start only fills the cache.
    let mut core = setup.start();
    core.wait_for_channels(1).await;
    setup.channel(2).await;
    assert_eq!(core.next_channel().await.get(), 2);
    core.stop().await;

    setup.channel(3).await;

    // Without the start of the session, only what was saved can still help.
    let key = setup.key("stream");
    let () = setup
        .redis
        .xtrim(key, redis::streams::StreamMaxlen::Equals(1))
        .await
        .unwrap();

    let mut core = setup.start();
    core.wait_for_channels(3).await;
    setup.channel(4).await;
    assert_eq!(core.next_channel().await.get(), 4);
    assert_eq!(core.cache.me().unwrap().application_id.get(), 98);
    core.stop().await;
}

#[tokio::test]
async fn starts_over_with_a_new_session() {
    let mut setup = Setup::new("session").await;
    setup.begin("first").await;
    setup.channel(1).await;
    let mut core = setup.start();
    core.wait_for_channels(1).await;

    setup.begin("second").await;
    setup.channel(2).await;
    setup.channel(3).await;
    core.wait_for_channels(2).await;

    // An event that never arrived means the rest can't be trusted either.
    setup.sequence += 1;
    setup.channel(4).await;
    let mut subscription = setup.client.get_async_pubsub().await.unwrap();
    subscription.subscribe(setup.key("control")).await.unwrap();

    let request = timeout(PATIENCE, subscription.on_message().next())
        .await
        .expect("the core asks for a new session")
        .unwrap();
    let request: Value = serde_json::from_slice(request.get_payload_bytes()).unwrap();
    assert_eq!(request["op"], "reconnect");
    assert_eq!(request["epoch"], "second");

    setup.begin("third").await;
    core.wait_for_channels(0).await;

    // It's live once it read up to the newest event, which this may or may not be before.
    tokio::time::sleep(Duration::from_secs(2)).await;
    setup.channel(5).await;
    assert_eq!(core.next_channel().await.get(), 5);
    core.stop().await;
}

#[tokio::test]
async fn skips_an_event_it_cannot_read() {
    let mut setup = Setup::new("unreadable").await;
    setup.begin("first").await;
    let mut core = setup.start();
    timeout(PATIENCE, async {
        while core.cache.guild_ids().is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;

    setup
        .publish("CHANNEL_CREATE", json!({ "guild_id": GUILD }))
        .await;
    setup.channel(1).await;
    assert_eq!(core.next_channel().await.get(), 1);
    core.stop().await;
}
