//! The connection to Discord. Each shard's events go to its Redis stream, in the order Discord
//! sent them, where the core and the media service read them.

pub mod owned;

use std::{convert::Infallible, time::Duration};

use futures_util::StreamExt;
use redis::{Client, aio::ConnectionManager};
use repaint_service::{
    environment, info,
    log::{self, Outage},
    stream::read_ends,
    warning,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
    time::{self, Instant, MissedTickBehavior},
};
use twilight_gateway::{
    CloseFrame, ConfigBuilder, Intents, Message, Session, Shard, ShardId, ShardState,
    error::{ReceiveMessageError, ReceiveMessageErrorType},
    queue::InMemoryQueue,
};
use uuid::Uuid;

use crate::{
    messages::{Saves, parse_event},
    statuses::{Filter, Filtered, Statuses},
};
use owned::{Dispatch, NewSession, Outbox, Owned, Publisher, Recoveries, Resumed, Work};

/// What Repaint needs to hear from Discord. GUILD_PRESENCES is added for custom statuses.
pub const INTENTS: Intents = Intents::GUILDS
    .union(Intents::GUILD_MEMBERS)
    .union(Intents::GUILD_MESSAGES)
    .union(Intents::GUILD_WEBHOOKS)
    .union(Intents::MESSAGE_CONTENT)
    .union(Intents::GUILD_MODERATION)
    .union(Intents::AUTO_MODERATION_EXECUTION)
    .union(Intents::GUILD_VOICE_STATES)
    .union(Intents::GUILD_MESSAGE_REACTIONS);

/// How many of the core's requests may wait for one shard.
const REQUEST_CAPACITY: usize = 256;

/// How long the last events may take to reach Redis when stopping.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// The settings for the Discord connection, read from the environment.
pub struct Settings {
    pub token: String,
    pub redis_url: String,
    pub namespace: String,
    pub shard_count: u32,
    /// Whether members' custom statuses should be read, if Discord allows it.
    pub wants_statuses: bool,
}

impl Settings {
    pub fn read() -> Result<Self, String> {
        Ok(Self {
            token: environment::text("BOT_TOKEN").ok_or("Set BOT_TOKEN.")?,
            redis_url: environment::text("GATEWAY_REDIS_URL").ok_or("Set GATEWAY_REDIS_URL.")?,
            namespace: environment::namespace()?,
            shard_count: environment::number("SHARD_COUNT", 1, 1, 65_535)? as u32,
            wants_statuses: match environment::text("GATEWAY_STATUSES").as_deref() {
                None | Some("false") => false,
                Some("true") => true,
                Some(_) => return Err("GATEWAY_STATUSES must be true or false.".to_owned()),
            },
        })
    }
}

/// What every shard connects with.
#[derive(Clone)]
pub struct Gateway {
    pub token: String,
    pub namespace: String,
    pub shard_count: u32,
    pub client: Client,
    pub redis: ConnectionManager,
    /// Spaces out new sessions, which Discord limits.
    pub queue: InMemoryQueue,
    /// Where custom statuses are read, or none when they aren't.
    pub statuses: Option<Statuses>,
    /// Another address to connect to, for tests.
    pub url: Option<String>,
}

impl Gateway {
    /// Starts every shard.
    ///
    /// # Returns
    ///
    /// The running shards. One that ends with an error can't go on, and the relay should restart.
    pub fn start(
        &self,
        saves: Vec<Saves>,
        stopping: &watch::Receiver<bool>,
    ) -> JoinSet<Result<(), String>> {
        let mut shards = JoinSet::new();

        for (shard_id, saves) in (0..).zip(saves) {
            shards.spawn(self.clone().run_shard(shard_id, saves, stopping.clone()));
        }
        shards
    }

    /// Runs a shard from taking it over to giving it up.
    async fn run_shard(
        self,
        shard_id: u32,
        saves: Saves,
        stopping: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut owned = Owned::new(self.redis.clone(), &self.namespace, shard_id);
        let mut stop = stopping.clone();

        tokio::select! {
            taken = owned.take() => taken?,
            _ = stop.wait_for(|is_stopping| *is_stopping) => return Ok(()),
        }

        let result = self.run_owned(shard_id, saves, &owned, stopping).await;
        owned.release().await;

        result
    }

    async fn run_owned(
        &self,
        shard_id: u32,
        mut saves: Saves,
        owned: &Owned,
        mut stopping: watch::Receiver<bool>,
    ) -> Result<(), String> {
        // Another relay may have written to the stream until now.
        let ends = read_ends(&mut self.redis.clone(), &owned.keys.stream).await?;
        if let Some((_, newest)) = ends {
            saves.miss(newest);
        }

        let intents = match &self.statuses {
            Some(_) => INTENTS | Intents::GUILD_PRESENCES,
            None => INTENTS,
        };

        // shortcut: with custom statuses on, a restart starts a new session. Resuming one would
        // forget which statuses were seen, and pass all of them on as new. Save them to resume.
        let resumed = match &self.statuses {
            Some(_) => None,
            None => owned.resumable(self.shard_count, intents.bits()).await?,
        };

        let mut config = ConfigBuilder::new(self.token.clone(), intents).queue(self.queue.clone());
        if let Some(url) = &self.url {
            config = config.proxy_url(url.clone());
        }

        if let Some(resumed) = &resumed {
            config = config
                .session(Session::new(resumed.sequence, resumed.session_id.clone()))
                .resume_url(resumed.url.clone());
        }

        let shard = Shard::with_config(ShardId::new(shard_id, self.shard_count), config.build());
        let (outbox, items) = Outbox::new();
        let (request_sender, requests) = mpsc::channel::<Request>(REQUEST_CAPACITY);
        let mut connection = Connection::new(
            shard_id,
            shard,
            outbox,
            requests,
            resumed,
            self.statuses.as_ref().map(Statuses::filter),
        );

        let mut publishing = std::pin::pin!(
            Publisher::new(owned.clone(), saves, self.shard_count, intents.bits()).run(items)
        );

        let result = tokio::select! {
            result = connection.run() => result,
            result = &mut publishing => return result,
            result = owned.keep() => result,
            never = listen(&self.client, owned, &self.namespace, request_sender) => match never {},
            _ = stopping.wait_for(|is_stopping| *is_stopping) => Ok(()),
        };

        // Discord keeps the session for a while, so the next start can go on with it. Whatever
        // doesn't reach Redis now is sent again then.
        connection.close().await;
        let _ = tokio::time::timeout(DRAIN_TIMEOUT, publishing).await;

        result
    }
}

// One shard's connection to Discord: reads what Discord sends, numbers it, and hands it on to
// be published.

/// How often the core hears that the shard is alive.
const HEARTBEAT_EVERY: Duration = Duration::from_secs(5);

/// How long saying goodbye to Discord may take.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// The code the TypeScript version reports when it reconnects by itself.
const RECONNECTING: u16 = 4200;

/// A heartbeat unanswered for this long is why the connection was dropped.
const UNANSWERED: Duration = Duration::from_secs(20);

/// The answer when a request couldn't be met.
pub const REQUEST_FAILED: &str =
    "The relay couldn't complete this request. The shard may still be connecting.";

/// A payload from Discord, without reading what's in it.
#[derive(Deserialize)]
struct Packet<'raw> {
    op: u8,
    s: Option<u64>,
    #[serde(borrow)]
    t: Option<&'raw str>,
    #[serde(borrow)]
    d: Option<&'raw RawValue>,
}

/// A shard's connection, and where its session is.
pub struct Connection {
    shard_id: u32,
    shard: Shard<InMemoryQueue>,
    outbox: Outbox,
    requests: mpsc::Receiver<Request>,
    filter: Option<Filter>,

    /// This session's own name, or none before the first one.
    epoch: Option<String>,
    /// The last sequence Discord sent.
    seen: u64,
    /// The last sequence handed on. Those after it were left out.
    passed: u64,

    is_connected: bool,
    /// Whether Discord has sent everything the shard missed.
    is_ready: bool,
    /// Whether what still arrives belongs to a session that was given up.
    is_abandoned: bool,
    latency: Duration,
    answered: Option<Instant>,
    dispatched: Option<Instant>,
    recoveries: Recoveries,
}

impl Connection {
    pub fn new(
        shard_id: u32,
        shard: Shard<InMemoryQueue>,
        outbox: Outbox,
        requests: mpsc::Receiver<Request>,
        resumed: Option<Resumed>,
        filter: Option<Filter>,
    ) -> Self {
        let sequence = resumed.as_ref().map_or(0, |resumed| resumed.sequence);

        Self {
            shard_id,
            shard,
            outbox,
            requests,
            filter,
            epoch: resumed.map(|resumed| resumed.epoch),
            seen: sequence,
            passed: sequence,
            is_connected: false,
            is_ready: false,
            is_abandoned: false,
            latency: Duration::ZERO,
            answered: None,
            dispatched: None,
            recoveries: Recoveries::new(shard_id),
        }
    }

    /// Reads from Discord, reconnecting as needed.
    ///
    /// # Errors
    ///
    /// Returns an error when Discord refuses to have the shard back.
    pub async fn run(&mut self) -> Result<(), String> {
        let mut ticker = time::interval(HEARTBEAT_EVERY);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        self.announce(EventKind::GatewaySyncStart, None).await;

        loop {
            tokio::select! {
                received = self.shard.next() => match received {
                    Some(Ok(Message::Text(raw))) => self.receive(raw).await,
                    Some(Ok(Message::Close(frame))) => {
                        self.closed(frame.map_or(1006, |frame| frame.code)).await;
                    }
                    Some(Err(error)) => self.failed(&error).await,
                    None => return Err(format!("Shard {} can't connect again.", self.shard_id)),
                },
                Some(request) = self.requests.recv() => self.answer(request).await,
                _ = ticker.tick() => {
                    self.recoveries.check();
                    // These go on while the shard reconnects, so the core can tell that from a
                    // relay that's gone.
                    if let Some(epoch) = &self.epoch {
                        let latency = self.latency.as_secs_f64() * 1_000.0;
                        let frame = heartbeat(self.shard_id, epoch, self.passed, latency);
                        self.outbox.send(Work::Announce(frame)).await;
                    }
                }
            }
        }
    }

    /// Says goodbye in the way that lets the session go on later.
    pub async fn close(mut self) {
        // Discord already closed it for good, and reading on would panic.
        if self.shard.state() == ShardState::FatallyClosed {
            return;
        }

        self.shard.close(CloseFrame::RESUME);
        let _ = time::timeout(CLOSE_TIMEOUT, async {
            while let Some(Ok(message)) = self.shard.next().await {
                if message.is_close() {
                    break;
                }
            }
        })
        .await;
    }

    async fn receive(&mut self, raw: String) {
        let Ok(packet) = serde_json::from_str::<Packet>(&raw) else {
            warning!("Shard {} received something unreadable.", self.shard_id);
            return;
        };

        match (packet.op, packet.t, packet.s, packet.d) {
            (0, Some(kind), Some(sequence), Some(data)) => {
                self.dispatch(kind, sequence, data, &raw).await;
            }
            (7, ..) => {
                self.disconnected(
                    RECONNECTING,
                    "discord_reconnect",
                    "Discord asked the shard to reconnect.",
                )
                .await;
            }
            (9, ..) if self.shard.session().is_some() => {
                self.disconnected(
                    RECONNECTING,
                    "resume_requested",
                    "Discord couldn't continue the session just now.",
                )
                .await;
            }
            (9, ..) => {
                self.disconnected(
                    1000,
                    "normal_close",
                    "Discord couldn't continue the session.",
                )
                .await;
            }
            (10, ..) => {
                self.is_connected = true;
                self.is_abandoned = false;
                self.answered = None;
                self.dispatched = None;
                self.announce(EventKind::GatewayConnect, None).await;
            }
            (11, ..) => {
                self.answered = Some(Instant::now());
                if let Some(latency) = self.shard.latency().recent().first() {
                    self.latency = *latency;
                }
            }
            _ => {}
        }
    }

    async fn dispatch(&mut self, kind: &str, sequence: u64, data: &RawValue, raw: &str) {
        self.dispatched = Some(Instant::now());
        if self.is_abandoned {
            return;
        }

        let is_ready = kind == "READY";
        if is_ready {
            self.epoch = Some(Uuid::new_v4().to_string());
            self.seen = sequence.saturating_sub(1);
            self.passed = self.seen;
        }

        // Discord sends some again when a session goes on.
        if sequence <= self.seen {
            return;
        }

        let epoch = match &self.epoch {
            Some(epoch) if sequence == self.seen + 1 => epoch.clone(),
            _ => {
                let missing = "Discord skipped some of the session's events.";
                return self.start_over(missing).await;
            }
        };

        self.seen = sequence;

        let filtered = match &mut self.filter {
            Some(filter) => filter.apply(kind, sequence, data),
            None => Filtered::Unchanged,
        };
        let frame = match &filtered {
            Filtered::Unchanged => dispatch(self.shard_id, &epoch, sequence, self.passed, raw),
            Filtered::Changed(packet) => {
                dispatch(self.shard_id, &epoch, sequence, self.passed, packet)
            }
            Filtered::LeftOut => return,
        };

        let event = parse_event(kind, data.get()).unwrap_or_else(|problem| {
            warning!(
                "Shard {}'s {kind} number {sequence} won't be in the stored messages: {problem}.",
                self.shard_id
            );
            None
        });

        let session = match (is_ready, self.shard.session(), self.shard.resume_url()) {
            (true, Some(session), Some(url)) => Some(NewSession {
                id: session.id().to_owned(),
                url: url.to_owned(),
            }),
            _ => None,
        };

        let dispatch = Box::new(Dispatch {
            epoch,
            sequence,
            previous: self.passed,
            frame,
            session,
        });

        self.passed = sequence;
        self.outbox.send(Work::Dispatch(dispatch, event)).await;

        if is_ready || kind == "RESUMED" {
            self.is_ready = true;
            self.recoveries.connected(!is_ready);
            let kind = if is_ready {
                EventKind::ShardReady
            } else {
                EventKind::ShardResume
            };
            self.announce(kind, None).await;
            self.announce(EventKind::GatewaySyncComplete, None).await;
        }
    }

    async fn closed(&mut self, code: u16) {
        // Discord closes the other side after the shard already hung up.
        if !self.is_connected {
            return;
        }

        let latency = self.shard.latency();
        let is_unanswered = latency.received().is_none()
            && latency
                .sent()
                .is_some_and(|sent| sent.elapsed() >= UNANSWERED);

        if code == 1006 && is_unanswered {
            self.disconnected(
                RECONNECTING,
                "heartbeat_timeout",
                "Discord stopped answering on the connection.",
            )
            .await;
        } else {
            let (cause, reason) = describe(code);
            self.disconnected(code, cause, reason).await;
        }
    }

    async fn failed(&mut self, error: &ReceiveMessageError) {
        match error.kind() {
            ReceiveMessageErrorType::Reconnect => {
                let source = std::error::Error::source(error);
                let problem = source.map_or_else(String::new, ToString::to_string);
                self.recoveries.connecting_failed(&problem);
            }
            ReceiveMessageErrorType::Compression => {
                self.disconnected(
                    RECONNECTING,
                    "resume_requested",
                    "Something Discord sent couldn't be decompressed.",
                )
                .await;
            }
            // The error itself holds what was sent, which stays out of the log.
            _ => warning!(
                "Shard {} received something that couldn't be read.",
                self.shard_id
            ),
        }
    }

    async fn disconnected(&mut self, code: u16, cause: &'static str, reason: &str) {
        if !self.is_connected {
            return;
        }

        self.is_connected = false;
        self.is_ready = false;

        let ago = |time: Option<Instant>| time.map(|time| time.elapsed().as_millis() as u64);
        let event = Disconnect {
            close_code: code,
            cause,
            recovery: match self.shard.state() {
                ShardState::FatallyClosed => Recovery::None,
                _ if self.is_abandoned || self.shard.session().is_none() => Recovery::Identify,
                _ => Recovery::Resume,
            },
            reason: reason.to_owned(),
            last_heartbeat_ack_ago_ms: ago(self.answered),
            last_dispatch_ago_ms: ago(self.dispatched),
        };

        self.recoveries.disconnected(&event);
        self.announce(EventKind::GatewayDisconnect, Some(&event))
            .await;
        self.announce(EventKind::GatewaySyncStart, None).await;
    }

    /// Gives up the session and starts a new one.
    async fn start_over(&mut self, reason: &str) {
        self.is_abandoned = true;
        self.shard.close(CloseFrame::NORMAL);
        self.disconnected(1000, "normal_close", reason).await;
    }

    async fn answer(&mut self, request: Request) {
        let is_met = match request.action {
            Action::Send(command) => {
                if self.is_ready {
                    self.shard.send(command);
                }
                self.is_ready
            }
            // A session that's already gone, or still starting, doesn't need replacing.
            Action::Reconnect { epoch } => {
                if self.is_ready && self.epoch.as_ref() == Some(&epoch) {
                    info!(
                        "The core asked for a new session on shard {}.",
                        self.shard_id
                    );
                    self.start_over("The core asked for a new session.").await;
                }
                true
            }
            Action::Unsupported => false,
        };

        let message = if is_met {
            serde_json::json!({ "id": request.id })
        } else {
            serde_json::json!({ "id": request.id, "error": REQUEST_FAILED })
        };

        self.outbox
            .send(Work::Reply {
                channel: request.reply,
                message: message.to_string(),
            })
            .await;
    }

    async fn announce(&mut self, kind: EventKind, disconnect: Option<&Disconnect>) {
        let frame = lifecycle(self.shard_id, kind, disconnect);
        self.outbox.send(Work::Announce(frame)).await;
    }
}

// What the relay asks Discord before it connects.

const API: &str = "https://discord.com/api/v10";
const ATTEMPTS: u32 = 3;
const TIMEOUT: Duration = Duration::from_secs(10);

/// The application flags that allow the presence intent, for large and small bots.
const PRESENCE_FLAGS: u64 = 1 << 12 | 1 << 13;

/// Asks how many sessions may be started, and makes the queue that keeps to it.
///
/// # Errors
///
/// Returns an error when Discord refuses the token or can't be asked.
pub async fn session_queue(http: &reqwest::Client, token: &str) -> Result<InMemoryQueue, String> {
    #[derive(Deserialize)]
    struct Gateway {
        session_start_limit: Limit,
    }

    #[derive(Deserialize)]
    struct Limit {
        total: u32,
        remaining: u32,
        reset_after: u64,
        max_concurrency: u16,
    }

    let limit = ask::<Gateway>(http, token, "/gateway/bot")
        .await?
        .session_start_limit;

    if limit.remaining < 10 {
        warning!(
            "Discord allows {} more new sessions in the next {}.",
            limit.remaining,
            repaint_service::log::duration(Duration::from_millis(limit.reset_after))
        );
    }

    Ok(InMemoryQueue::new(
        limit.max_concurrency.max(1),
        limit.remaining.min(limit.total),
        Duration::from_millis(limit.reset_after),
        limit.total,
    ))
}

/// Checks whether the application may ask for presences. Asking without being allowed to would
/// close every shard, so everything else runs without them instead.
pub async fn allows_presences(http: &reqwest::Client, token: &str) -> bool {
    #[derive(Deserialize)]
    struct Application {
        flags: u64,
    }

    match ask::<Application>(http, token, "/applications/@me").await {
        Ok(application) if application.flags & PRESENCE_FLAGS != 0 => true,
        Ok(_) => {
            warning!(
                "GATEWAY_STATUSES is on, but the application doesn't have the presence intent, so custom statuses aren't read. Everything else runs. Restart the relay once Discord grants the intent."
            );
            false
        }
        Err(problem) => {
            warning!(
                "GATEWAY_STATUSES is on, but the presence intent couldn't be checked, so custom statuses aren't read. Everything else runs. Restart the relay to check again. {problem}"
            );
            false
        }
    }
}

async fn ask<Answer: DeserializeOwned>(
    http: &reqwest::Client,
    token: &str,
    path: &str,
) -> Result<Answer, String> {
    let mut problem = String::new();

    for attempt in 1..=ATTEMPTS {
        let response = http
            .get(format!("{API}{path}"))
            .header("Authorization", format!("Bot {token}"))
            .timeout(TIMEOUT)
            .send()
            .await;

        problem = match response {
            Ok(response) if response.status().as_u16() == 401 => {
                return Err("Discord refused the bot's token. Check BOT_TOKEN.".to_owned());
            }
            Ok(response) if response.status().is_success() => {
                let answer = response.bytes().await.map_err(|error| error.to_string());
                match answer.map(|body| serde_json::from_slice(&body)) {
                    Ok(Ok(answer)) => return Ok(answer),
                    Ok(Err(error)) => error.to_string(),
                    Err(error) => error,
                }
            }
            Ok(response) => format!("status {}", response.status()),
            Err(error) => error.to_string(),
        };

        if attempt < ATTEMPTS {
            time::sleep(Duration::from_secs(attempt.into())).await;
        }
    }

    Err(format!("Discord couldn't be asked for {path}: {problem}."))
}

// What Discord's close codes mean, for the log and the core.

/// Says why a connection closed with a code.
///
/// # Returns
///
/// A short name for the cause, and a sentence about it.
pub fn describe(code: u16) -> (&'static str, &'static str) {
    match code {
        1000 | 1001 => ("normal_close", "The connection closed normally."),
        1006 => (
            "abrupt_close",
            "The connection ended without a goodbye. Discord or the network in between dropped it.",
        ),
        4000 => (
            "discord_error",
            "Discord closed the connection because of an error on its side.",
        ),
        4001 => (
            "invalid_opcode",
            "Discord didn't know an opcode it was sent. Check the commands the core sends.",
        ),
        4002 => (
            "invalid_payload",
            "Discord couldn't read a command it was sent. Check the commands the core sends.",
        ),
        4003 => (
            "not_authenticated",
            "Discord received a command before the shard had identified itself.",
        ),
        4004 => (
            "authentication_failed",
            "Discord refused the bot's token. Check BOT_TOKEN.",
        ),
        4005 => (
            "already_authenticated",
            "Discord was sent a second identification on one connection.",
        ),
        4007 => (
            "invalid_sequence",
            "Discord can't continue the session from where it stopped.",
        ),
        4008 => (
            "gateway_rate_limit",
            "The shard sent Discord commands too quickly.",
        ),
        4009 => ("session_expired", "The session timed out."),
        4010 => (
            "invalid_shard",
            "Discord refused the shard. Check SHARD_COUNT.",
        ),
        4011 => (
            "sharding_required",
            "The bot is in too many servers for this many shards. Raise SHARD_COUNT.",
        ),
        4012 => (
            "invalid_gateway_version",
            "Discord no longer supports this version of its gateway. The relay needs an update.",
        ),
        4013 => (
            "invalid_intents",
            "Discord didn't understand the intents the relay asked for.",
        ),
        4014 => (
            "disallowed_intents",
            "Discord refused the intents the relay asked for. Check that the application has the server members and message content intents in Discord's Developer Portal, and the presence intent if GATEWAY_STATUSES is on.",
        ),
        _ => (
            "unknown_close",
            "The connection closed with a code the relay doesn't know.",
        ),
    }
}

// What the relay publishes. Dispatches go to the shard's stream; heartbeats and lifecycle frames
// only reach whoever is listening right then. The TypeScript version reads the same frames.

/// Wraps a packet from Discord, exactly as it was sent, with its place in the session.
///
/// # Arguments
///
/// * `previous` - The sequence published before this one. It's only named when some in between
///   were left out.
pub fn dispatch(shard_id: u32, epoch: &str, sequence: u64, previous: u64, packet: &str) -> String {
    let left_out = if previous + 1 == sequence {
        String::new()
    } else {
        format!(r#""previous":{previous},"#)
    };

    format!(
        r#"{{"version":1,"kind":"dispatch","shardId":{shard_id},"epoch":"{epoch}","sequence":{sequence},{left_out}"packet":{packet}}}"#
    )
}

/// Says the shard is alive, and how far its stream goes.
pub fn heartbeat(shard_id: u32, epoch: &str, sequence: u64, latency_ms: f64) -> String {
    serde_json::json!({
        "version": 1,
        "kind": "heartbeat",
        "shardId": shard_id,
        "epoch": epoch,
        "sequence": sequence,
        "latency": latency_ms
    })
    .to_string()
}

/// Something that happened to a shard's connection.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EventKind {
    GatewayConnect,
    GatewayDisconnect,
    GatewaySyncStart,
    GatewaySyncComplete,
    ShardReady,
    ShardResume,
}

/// How a shard gets its connection back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Recovery {
    Resume,
    Identify,
    None,
}

/// Why a shard's connection ended.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Disconnect {
    pub close_code: u16,
    pub cause: &'static str,
    pub recovery: Recovery,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_heartbeat_ack_ago_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_dispatch_ago_ms: Option<u64>,
}

/// Announces what happened to a shard's connection.
pub fn lifecycle(shard_id: u32, kind: EventKind, disconnect: Option<&Disconnect>) -> String {
    #[derive(Serialize)]
    struct Frame<'event> {
        version: u8,
        kind: &'static str,
        event: Event<'event>,
    }

    #[derive(Serialize)]
    struct Event<'event> {
        #[serde(rename = "type")]
        kind: EventKind,
        #[serde(rename = "shardId")]
        shard_id: u32,
        #[serde(flatten)]
        disconnect: Option<&'event Disconnect>,
    }

    serde_json::to_string(&Frame {
        version: 1,
        kind: "lifecycle",
        event: Event {
            kind,
            shard_id,
            disconnect,
        },
    })
    .unwrap_or_default()
}

// Requests for a shard, which arrive on a Redis channel: commands to send to Discord, and
// asking for a new session when the stream no longer reaches back to where this one started.

/// The gateway commands that may be sent: presence, voice state, members and soundboard sounds.
const SENDABLE: [u8; 4] = [3, 4, 8, 31];

const RETRY_DELAY: Duration = Duration::from_secs(1);

/// The largest request that's read.
const MAX_BYTES: usize = 8 * 1024 * 1024;

/// What's asked of a shard.
#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    /// Send Discord this command.
    Send(String),
    /// Start a new session, unless this one is already gone.
    Reconnect { epoch: String },
    /// Something only relays that remember servers can do.
    Unsupported,
}

/// A request, and where its answer goes.
#[derive(Debug, PartialEq, Eq)]
pub struct Request {
    pub id: String,
    pub reply: String,
    pub action: Action,
}

/// Passes on requests for a shard for as long as it runs.
pub async fn listen(
    client: &Client,
    owned: &Owned,
    namespace: &str,
    requests: mpsc::Sender<Request>,
) -> Infallible {
    let mut outage = Outage::new("trying again every second");

    loop {
        let problem = match client.get_async_pubsub().await {
            Ok(mut subscription) => match subscription.subscribe(&owned.keys.control).await {
                Ok(()) => {
                    if let Some(lasted) = outage.recover() {
                        info!(
                            "Requests for shards arrive again after {}.",
                            log::duration(lasted)
                        );
                    }

                    let mut messages = subscription.on_message();

                    while let Some(message) = messages.next().await {
                        let request = parse(message.get_payload_bytes(), namespace);
                        // A shard with this many waiting isn't going to get to it in time.
                        if let Some(request) = request {
                            let _ = requests.try_send(request);
                        }
                    }

                    "the connection closed".to_owned()
                }
                Err(error) => error.to_string(),
            },
            Err(error) => error.to_string(),
        };

        if let Some(progress) = outage.fail() {
            warning!("Requests for shards can't be read from Redis ({problem}); {progress}.");
        }

        time::sleep(RETRY_DELAY).await;
    }
}

/// Reads a request, or none when it isn't one.
fn parse(raw: &[u8], namespace: &str) -> Option<Request> {
    #[derive(Deserialize)]
    struct Wire<'raw> {
        id: String,
        reply: String,
        op: String,
        epoch: Option<String>,
        #[serde(borrow)]
        payload: Option<&'raw RawValue>,
    }

    #[derive(Deserialize)]
    struct Command<'raw> {
        op: u8,
        #[serde(borrow)]
        d: &'raw RawValue,
    }

    if raw.len() > MAX_BYTES {
        return None;
    }

    let wire: Wire = serde_json::from_slice(raw).ok()?;
    let reply_id = wire
        .reply
        .strip_prefix(namespace)?
        .strip_prefix(":reply:")?;
    Uuid::try_parse(reply_id).ok()?;
    Uuid::try_parse(&wire.id).ok()?;

    let action = match wire.op.as_str() {
        "send" => {
            let payload = wire.payload?.get();
            let command: Command = serde_json::from_str(payload).ok()?;

            if !SENDABLE.contains(&command.op) || !command.d.get().starts_with('{') {
                return None;
            }
            Action::Send(payload.to_owned())
        }
        "reconnect" => Action::Reconnect { epoch: wire.epoch? },
        "checkpoint" => Action::Unsupported,
        _ => return None,
    };

    Some(Request {
        id: wire.id,
        reply: wire.reply,
        action,
    })
}

#[cfg(test)]
mod request_tests {
    use super::*;

    const ID: &str = "0b0e2c50-9d3c-4c55-8a5e-0f5a3a1f0c11";

    fn read(op: &str, more: &str) -> Option<Action> {
        let raw = format!(
            r#"{{"op":"{op}","shardId":0,"id":"{ID}","reply":"repaint:reply:{ID}"{more}}}"#
        );
        parse(raw.as_bytes(), "repaint").map(|request| request.action)
    }

    #[test]
    fn reads_only_known_requests() {
        let members = r#"{"op":8,"d":{"guild_id":"1"}}"#;

        assert_eq!(
            read("send", &format!(r#","payload":{members}"#)),
            Some(Action::Send(members.to_owned()))
        );
        assert_eq!(read("send", r#","payload":{"op":2,"d":{}}"#), None);
        assert_eq!(read("send", r#","payload":{"op":8,"d":1}"#), None);
        assert_eq!(read("reconnect", ""), None);
        assert_eq!(read("checkpoint", ""), Some(Action::Unsupported));
        assert_eq!(read("other", ""), None);
        assert_eq!(parse(b"{}", "repaint"), None);

        // Answers only go to this namespace's reply channels.
        let raw = format!(r#"{{"op":"checkpoint","id":"{ID}","reply":"other:reply:{ID}"}}"#);
        assert_eq!(parse(raw.as_bytes(), "repaint"), None);
    }
}
