//! Requests to the relay and the media service, over one connection each that many share.

use std::{
    collections::HashMap,
    io,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use repaint_service::{
    Address, Connection, connect, info,
    log::{self, Outage},
    protocol::{Frame, OP_PING, RESPONSE_ERROR, RESPONSE_OFFSET, encode_frame, read_frame},
    warning,
};
use serde::{Serialize, de::DeserializeOwned};
use tokio::{
    io::{AsyncWriteExt, ReadHalf, WriteHalf},
    sync::{mpsc, oneshot},
    time::timeout,
};

/// How long after a failed connection the next is tried.
const RECONNECT_DELAY: Duration = Duration::from_secs(1);

/// The most requests that may wait for a reply at once.
const MAX_WAITING: usize = 4_096;

/// Why a request got no answer.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RequestError {
    /// The code is one of those in `protocol`.
    #[error("the {service} refused a request: {message}")]
    Refused {
        service: &'static str,
        code: u16,
        message: String,
    },
    #[error("the {0} didn't answer in time")]
    TimedOut(&'static str),
    #[error("the {0} can't be reached: {1}")]
    Unreachable(&'static str, String),
    #[error("too many requests to the {0} are waiting")]
    Full(&'static str),
    /// Newer or older than the core, so nothing it answers can be trusted.
    #[error("the {service} speaks version {found}, but the core needs version {needed}")]
    WrongVersion {
        service: &'static str,
        found: u8,
        needed: u8,
    },
    #[error("the {0} sent something unexpected: {1}")]
    Unexpected(&'static str, String),
}

/// A service the core sends requests to. It connects when it's first needed, and again after the
/// connection is lost.
pub struct Socket {
    /// What logs call it, such as "relay".
    service: &'static str,
    address: Address,
    version: u8,
    connection: tokio::sync::Mutex<State>,
}

#[derive(Default)]
struct State {
    open: Option<Arc<Open>>,
    /// The last failure to connect, and when.
    failed: Option<(Instant, RequestError)>,
    outage: Outage,
}

impl Socket {
    /// # Arguments
    ///
    /// * `version` - The version of its requests that the core was written for.
    pub fn new(service: &'static str, address: Address, version: u8) -> Self {
        Self {
            service,
            address,
            version,
            connection: tokio::sync::Mutex::default(),
        }
    }

    /// Connects, unless it already is.
    ///
    /// # Errors
    ///
    /// Returns an error when the service can't be reached or has another version.
    pub async fn connect(&self) -> Result<(), RequestError> {
        self.open().await.map(|_| ())
    }

    /// Sends a request and waits for its reply.
    ///
    /// # Arguments
    ///
    /// * `patience` - How long all of it may take.
    ///
    /// # Errors
    ///
    /// Returns an error when the service can't be reached, refuses, or takes too long.
    pub async fn request<Reply: DeserializeOwned>(
        &self,
        opcode: u8,
        payload: &impl Serialize,
        patience: Duration,
    ) -> Result<Reply, RequestError> {
        let asking = async { self.open().await?.ask(opcode, payload).await };
        timeout(patience, asking)
            .await
            .unwrap_or(Err(RequestError::TimedOut(self.service)))
    }

    /// Gets the connection, opening one when there's none. Others wait meanwhile, and right after
    /// a failure they get the same one.
    async fn open(&self) -> Result<Arc<Open>, RequestError> {
        let mut state = self.connection.lock().await;
        if let Some(open) = state.open.as_ref().filter(|open| open.is_open()) {
            return Ok(Arc::clone(open));
        }
        if let Some((at, error)) = &state.failed
            && at.elapsed() < RECONNECT_DELAY
        {
            return Err(error.clone());
        }

        let opened = timeout(RECONNECT_DELAY * 5, self.start()).await;
        match opened.unwrap_or(Err(RequestError::TimedOut(self.service))) {
            Ok(open) => {
                if let Some(lasted) = state.outage.recover() {
                    info!(
                        "The {} is reachable again after {}.",
                        self.service,
                        log::duration(lasted)
                    );
                }
                state.failed = None;
                state.open = Some(Arc::clone(&open));
                Ok(open)
            }
            Err(error) => {
                if let Some(progress) = state.outage.fail() {
                    warning!("Requests fail because {error}; {progress}.");
                }
                state.open = None;
                state.failed = Some((Instant::now(), error.clone()));
                Err(error)
            }
        }
    }

    async fn start(&self) -> Result<Arc<Open>, RequestError> {
        let stream = connect(&self.address)
            .await
            .map_err(|error| RequestError::Unreachable(self.service, error.to_string()))?;
        let open = Open::start(self.service, stream);

        let (version,): (u8,) = open.ask(OP_PING, &()).await?;
        if version != self.version {
            return Err(RequestError::WrongVersion {
                service: self.service,
                found: version,
                needed: self.version,
            });
        }
        Ok(open)
    }
}

/// Requests by their ID, or none once the connection is lost.
type Waiting = Mutex<Option<HashMap<u32, oneshot::Sender<Frame>>>>;

/// A connection that's open.
struct Open {
    service: &'static str,
    frames: mpsc::Sender<Vec<u8>>,
    waiting: Arc<Waiting>,
    next_id: AtomicU32,
}

impl Open {
    fn start(service: &'static str, stream: Box<dyn Connection>) -> Arc<Self> {
        let (reader, writer) = tokio::io::split(stream);
        let (frames, outgoing) = mpsc::channel(256);
        let waiting: Arc<Waiting> = Arc::new(Mutex::new(Some(HashMap::new())));

        tokio::spawn({
            let waiting = Arc::clone(&waiting);
            async move {
                // Both end when the connection is lost, or when it isn't used anymore.
                tokio::select! {
                    _ = receive(reader, &waiting) => {}
                    _ = send(writer, outgoing) => {}
                }
                // Everyone who still waits is told by their sender being gone.
                lock(&waiting).take();
            }
        });

        Arc::new(Self {
            service,
            frames,
            waiting,
            next_id: AtomicU32::new(1),
        })
    }

    fn is_open(&self) -> bool {
        lock(&self.waiting).is_some()
    }

    async fn ask<Reply: DeserializeOwned>(
        &self,
        opcode: u8,
        payload: &impl Serialize,
    ) -> Result<Reply, RequestError> {
        let service = self.service;
        let closed = || RequestError::Unreachable(service, "the connection was closed".to_owned());
        let unexpected = |problem: String| RequestError::Unexpected(service, problem);

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let frame = encode_frame(opcode, id, payload)
            .map_err(|error| unexpected(format!("a request that can't be sent ({error})")))?;
        let (sender, reply) = oneshot::channel();
        {
            let mut waiting = lock(&self.waiting);
            let waiting = waiting.as_mut().ok_or_else(closed)?;
            if waiting.len() >= MAX_WAITING {
                return Err(RequestError::Full(service));
            }
            waiting.insert(id, sender);
        }
        // Whoever asks may stop waiting at any point.
        let _forget = Forget(&self.waiting, id);

        self.frames.send(frame).await.map_err(|_| closed())?;
        let reply = reply.await.map_err(|_| closed())?;
        let read = |error: rmp_serde::decode::Error| unexpected(error.to_string());
        if reply.opcode == RESPONSE_ERROR {
            let (code, message) = rmp_serde::from_slice(&reply.payload).map_err(read)?;
            return Err(RequestError::Refused {
                service,
                code,
                message,
            });
        }
        if reply.opcode != opcode.wrapping_add(RESPONSE_OFFSET) {
            return Err(unexpected(format!("opcode {}", reply.opcode)));
        }
        rmp_serde::from_slice(&reply.payload).map_err(read)
    }
}

/// Takes a request off the list when it's dropped.
struct Forget<'a>(&'a Waiting, u32);

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        if let Some(waiting) = lock(self.0).as_mut() {
            waiting.remove(&self.1);
        }
    }
}

async fn receive(mut stream: ReadHalf<Box<dyn Connection>>, waiting: &Waiting) -> io::Result<()> {
    while let Some(frame) = read_frame(&mut stream).await? {
        let asked = lock(waiting)
            .as_mut()
            .and_then(|waiting| waiting.remove(&frame.request_id));
        // It may have stopped waiting.
        if let Some(asked) = asked {
            let _ = asked.send(frame);
        }
    }
    Ok(())
}

async fn send(
    mut stream: WriteHalf<Box<dyn Connection>>,
    mut frames: mpsc::Receiver<Vec<u8>>,
) -> io::Result<()> {
    while let Some(frame) = frames.recv().await {
        stream.write_all(&frame).await?;
    }
    Ok(())
}

// Nothing panics halfway through a change, so what a poisoned lock holds is still right.
fn lock(waiting: &Waiting) -> MutexGuard<'_, Option<HashMap<u32, oneshot::Sender<Frame>>>> {
    waiting.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use repaint_service::protocol::ERROR_OVERLOADED;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    use super::*;

    const PATIENCE: Duration = Duration::from_secs(5);

    /// Answers one connection: opcode 2 with the request itself, but in reverse pairs, 3 with an
    /// error, 4 never, and 5 by hanging up.
    async fn serve(mut stream: TcpStream, version: u8) {
        let mut held: Option<Vec<u8>> = None;
        while let Ok(Some(frame)) = read_frame(&mut stream).await {
            let reply = |payload: &str| {
                encode_frame(frame.opcode + RESPONSE_OFFSET, frame.request_id, &payload).unwrap()
            };
            let reply = match frame.opcode {
                OP_PING => encode_frame(129, frame.request_id, &(version,)).unwrap(),
                2 => {
                    let text: String = rmp_serde::from_slice(&frame.payload).unwrap();
                    match held.take() {
                        None => {
                            held = Some(reply(&text));
                            continue;
                        }
                        Some(first) => [reply(&text), first].concat(),
                    }
                }
                3 => {
                    let error = (ERROR_OVERLOADED, "too much");
                    encode_frame(RESPONSE_ERROR, frame.request_id, &error).unwrap()
                }
                4 => continue,
                _ => return,
            };
            stream.write_all(&reply).await.unwrap();
        }
    }

    /// Starts a service on a free port. Its token is 32 bytes of 7.
    async fn start(version: u8) -> Socket {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut token = [0; 36];
                stream.read_exact(&mut token).await.unwrap();
                tokio::spawn(serve(stream, version));
            }
        });
        Socket::new("tester", Address::Tcp(address), 1)
    }

    fn set_token() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        // SAFETY: only these tests read or set it, and each waits for this to finish first.
        ONCE.call_once(|| unsafe { std::env::set_var("SERVICE_TOKEN", "7".repeat(32)) });
    }

    #[tokio::test]
    async fn matches_replies_to_requests() {
        set_token();
        let socket = start(1).await;
        let (one, two) = tokio::join!(
            socket.request::<String>(2, &"one", PATIENCE),
            socket.request::<String>(2, &"two", PATIENCE),
        );
        assert_eq!((one.unwrap(), two.unwrap()), ("one".into(), "two".into()));

        let refused = socket.request::<String>(3, &(), PATIENCE).await;
        assert!(matches!(
            refused,
            Err(RequestError::Refused { code: ERROR_OVERLOADED, message, .. }) if message == "too much"
        ));
    }

    #[tokio::test]
    async fn gives_up_and_connects_again() {
        set_token();
        let socket = start(1).await;
        let ignored = socket
            .request::<String>(4, &(), Duration::from_millis(50))
            .await;
        assert_eq!(ignored, Err(RequestError::TimedOut("tester")));
        let open = socket.open().await.unwrap();
        assert_eq!(lock(&open.waiting).as_ref().unwrap().len(), 0);

        let dropped = socket.request::<String>(5, &(), PATIENCE).await;
        assert!(matches!(dropped, Err(RequestError::Unreachable(..))));
        let refused = socket.request::<String>(3, &(), PATIENCE).await;
        assert!(matches!(refused, Err(RequestError::Refused { .. })));
    }

    #[tokio::test]
    async fn refuses_another_version() {
        set_token();
        let error = start(2).await.connect().await.unwrap_err();
        assert!(matches!(
            error,
            RequestError::WrongVersion {
                found: 2,
                needed: 1,
                ..
            }
        ));
    }
}
