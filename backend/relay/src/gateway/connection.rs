//! One shard's connection to Discord: reads what Discord sends, numbers it, and hands it on to
//! be published.

use std::time::Duration;

use futures_util::StreamExt;
use repaint_service::{info, warning};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::{
    sync::mpsc,
    time::{self, Instant, MissedTickBehavior},
};
use twilight_gateway::{
    CloseFrame, Message, Shard, ShardState,
    error::{ReceiveMessageError, ReceiveMessageErrorType},
    queue::InMemoryQueue,
};
use uuid::Uuid;

use crate::{
    gateway::{
        closes,
        control::{Action, Request},
        frames::{self, Disconnect, EventKind, Recovery},
        owned::{Dispatch, NewSession, Resumed},
        publisher::{Outbox, Work},
        recovery::Recoveries,
    },
    messages::parse_event,
    statuses::{Filter, Filtered},
};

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
                        let frame = frames::heartbeat(self.shard_id, epoch, self.passed, latency);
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
            Filtered::Unchanged => {
                frames::dispatch(self.shard_id, &epoch, sequence, self.passed, raw)
            }
            Filtered::Changed(packet) => {
                frames::dispatch(self.shard_id, &epoch, sequence, self.passed, packet)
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
            let (cause, reason) = closes::describe(code);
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
        let frame = frames::lifecycle(self.shard_id, kind, disconnect);
        self.outbox.send(Work::Announce(frame)).await;
    }
}
