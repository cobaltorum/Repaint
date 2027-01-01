//! Serves the dashboard and Plugin APIs over HTTP.

use std::{
    collections::HashMap,
    convert::Infallible,
    hash::Hash,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use http_body_util::{BodyExt, Full};
use hyper::{
    Request, Response, StatusCode,
    body::{Body, Bytes, Incoming},
    header::{CONNECTION, CONTENT_TYPE, HeaderName, HeaderValue},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
};
use jiff::Timestamp;
use repaint_service::warning;
use serde::Serialize;
use tokio::{
    net::TcpListener,
    sync::{Semaphore, watch},
    time::{self, timeout},
};

use super::utils::lock;

/// The most connections one API keeps at once. More wait to be accepted.
const MAX_CONNECTIONS: usize = 1_000;

/// How long sending the start of a request may take, and its body.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_TIMEOUT: Duration = Duration::from_secs(15);

const MAX_HEADERS: usize = 50;

/// How much of a body that's too large is still read. Closing a connection with more on its way
/// breaks it, and the caller never sees why it was refused.
const MAX_DISCARDED: usize = 1_024 * 1_024;

/// What a request is answered with.
pub struct Answer {
    status: StatusCode,
    body: Vec<u8>,
    headers: Vec<(HeaderName, HeaderValue)>,
}

impl Answer {
    pub fn json(status: StatusCode, body: &impl Serialize) -> Self {
        let (status, body) = match serde_json::to_vec(body) {
            Ok(body) => (status, body),
            Err(error) => {
                warning!("An answer can't be written as JSON: {error}.");
                (StatusCode::INTERNAL_SERVER_ERROR, b"{}".to_vec())
            }
        };

        let json = HeaderValue::from_static("application/json; charset=utf-8");
        Self {
            status,
            body,
            headers: vec![(CONTENT_TYPE, json)],
        }
    }

    pub fn with(mut self, name: HeaderName, value: impl ToString) -> Self {
        if let Ok(value) = HeaderValue::from_str(&value.to_string()) {
            self.headers.push((name, value));
        }
        self
    }

    /// Ends the connection, since the rest of the request wasn't read.
    pub fn closing(self) -> Self {
        self.with(CONNECTION, "close")
    }
}

impl From<Answer> for Response<Full<Bytes>> {
    fn from(answer: Answer) -> Self {
        let mut response = Self::new(Full::new(answer.body.into()));
        *response.status_mut() = answer.status;
        response.headers_mut().extend(answer.headers);
        response
    }
}

/// Listens on every address, over IPv4 as well where the system allows it.
pub async fn listen(port: u16) -> Result<TcpListener, String> {
    let everywhere: [IpAddr; 2] = [Ipv6Addr::UNSPECIFIED.into(), Ipv4Addr::UNSPECIFIED.into()];
    let addresses = everywhere.map(|address| SocketAddr::new(address, port));
    TcpListener::bind(&addresses[..])
        .await
        .map_err(|error| format!("Port {port} can't be listened on: {error}."))
}

/// Answers requests until it's told to stop, then finishes those it has.
pub async fn serve<Work>(
    listener: TcpListener,
    mut stopping: watch::Receiver<bool>,
    handle: impl Fn(Request<Incoming>, IpAddr) -> Work + Clone + Send + Sync + 'static,
) where
    Work: Future<Output = Answer> + Send + 'static,
{
    let mut server = http1::Builder::new();
    server
        .timer(TokioTimer::new())
        .header_read_timeout(HEAD_TIMEOUT)
        .max_headers(MAX_HEADERS);
    let connections = GracefulShutdown::new();
    let room = Arc::new(Semaphore::new(MAX_CONNECTIONS));

    let stopped = async move {
        // Nobody can say so anymore once the sender is gone.
        let _ = stopping.wait_for(|stops| *stops).await;
    };
    let mut stopped = pin!(stopped);
    loop {
        let accepted = async {
            let place = Arc::clone(&room).acquire_owned().await;
            (listener.accept().await, place)
        };
        let (stream, place) = tokio::select! {
            () = &mut stopped => break,
            (accepted, place) = accepted => match accepted {
                Ok((stream, caller)) => ((stream, caller.ip().to_canonical()), place),
                // The system may be out of files for a moment.
                Err(error) => {
                    warning!("A connection can't be accepted: {error}.");
                    time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
        };

        let ((stream, caller), handle) = (stream, handle.clone());
        let service = service_fn(move |request| {
            let answer = handle(request, caller);
            async move { Ok::<_, Infallible>(Response::from(answer.await)) }
        });
        let connection = server.serve_connection(TokioIo::new(stream), service);
        let connection = connections.watch(connection);
        tokio::spawn(async move {
            // Callers hang up all the time.
            let _ = connection.await;
            drop(place);
        });
    }

    connections.shutdown().await;
}

/// Why a request's body can't be used.
#[derive(Debug)]
pub enum BodyError {
    TooLarge,
    Broken,
}

pub async fn read_body(mut body: Incoming, most: usize) -> Result<Bytes, BodyError> {
    let end = most + MAX_DISCARDED;
    if body.size_hint().lower() > end as u64 {
        return Err(BodyError::TooLarge);
    }

    let read = async {
        let mut kept = Vec::new();
        let mut size = 0;
        while let Some(frame) = body.frame().await {
            let Ok(data) = frame.map_err(|_| BodyError::Broken)?.into_data() else {
                continue;
            };

            size += data.len();
            if size > end {
                break;
            }

            if size <= most {
                kept.extend_from_slice(&data);
            }
        }

        if size > most {
            Err(BodyError::TooLarge)
        } else {
            Ok(kept.into())
        }
    };

    timeout(BODY_TIMEOUT, read)
        .await
        .unwrap_or(Err(BodyError::Broken))
}

/// Reads a header, with the values of repeated ones joined.
pub fn header(request: &Request<Incoming>, name: &str) -> Option<String> {
    let values: Vec<_> = request
        .headers()
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect();
    (!values.is_empty()).then(|| values.join(","))
}

/// Compares secrets in a time that doesn't tell how much of them is right.
pub fn is_same(one: &[u8], other: &[u8]) -> bool {
    let pairs = one.iter().zip(other);
    one.len() == other.len() && pairs.fold(0, |found, (one, other)| found | (one ^ other)) == 0
}

/// Counts things within each minute.
pub struct Minutes<Key>(Mutex<(i64, HashMap<Key, i64>)>);

impl<Key> Default for Minutes<Key> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<Key: Eq + Hash> Minutes<Key> {
    /// The most things counted in a minute. More only happen in an attack, and aren't counted.
    const MAX_COUNTED: usize = 50_000;

    /// Counts one more, and returns how many there were this minute.
    pub fn count(&self, key: Key) -> i64 {
        let minute = Timestamp::now().as_second().div_euclid(60);
        let mut counted = lock(&self.0);
        if counted.0 != minute {
            *counted = (minute, HashMap::new());
        }

        if counted.1.len() >= Self::MAX_COUNTED && !counted.1.contains_key(&key) {
            return 1;
        }

        let count = counted.1.entry(key).or_default();
        *count += 1;

        *count
    }
}

/// Reads a port from the environment.
pub fn port(name: &str, default: u16) -> Result<u16, String> {
    let port = repaint_service::environment::number(name, default.into(), 1, 65_535)?;
    u16::try_from(port).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
    };

    use super::*;

    #[tokio::test]
    async fn answers_and_stops() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopping) = watch::channel(false);
        let server = tokio::spawn(serve(listener, stopping, |request, caller| async move {
            let status = match read_body(request.into_body(), 4).await {
                Ok(_) => StatusCode::OK,
                Err(_) => StatusCode::PAYLOAD_TOO_LARGE,
            };
            Answer::json(status, &caller.to_string()).closing()
        }));

        for (body, expected) in [("four", "200 OK"), ("five!", "413 Payload Too Large")] {
            let mut stream = TcpStream::connect(address).await.unwrap();
            let length = body.len();
            let request =
                format!("POST / HTTP/1.1\r\nHost: a\r\nContent-Length: {length}\r\n\r\n{body}");
            stream.write_all(request.as_bytes()).await.unwrap();

            let mut answer = String::new();
            stream.read_to_string(&mut answer).await.unwrap();
            assert!(
                answer.starts_with(&format!("HTTP/1.1 {expected}")),
                "{answer}"
            );
            assert!(answer.ends_with("\"127.0.0.1\""), "{answer}");
        }

        stop.send(true).unwrap();
        server.await.unwrap();
    }

    #[test]
    fn compares_and_counts() {
        assert!(is_same(b"abc", b"abc"));
        assert!(!is_same(b"abc", b"abd") && !is_same(b"abc", b"ab"));
        let counts = Minutes::default();
        assert_eq!(counts.count("a"), 1);
        assert_eq!(counts.count("b"), 1);
    }
}
