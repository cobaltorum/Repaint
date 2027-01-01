//! Downloads from Discord's media hosts, and nowhere else.
//!
//! Every URL is checked before it's requested, including each redirect, which is followed by hand.
//! Sizes are enforced while bytes arrive, so a server that lies about a file's length, or doesn't
//! send one, still can't push more than the cap through.

use std::{ops::Range, path::Path, time::Duration};

use futures_util::StreamExt;
use reqwest::{StatusCode, header};
use tokio::{
    fs::OpenOptions,
    io::{AsyncSeekExt, AsyncWriteExt},
    time::Instant,
};
use url::Url;

/// The most redirects followed for one download.
const MAX_REDIRECTS: usize = 3;

/// How long connecting to a host may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// How long to wait before trying a failed download again.
const RETRY_DELAY: Duration = Duration::from_secs(1);

/// The hosts Discord serves attachments, stickers, and emojis from.
const MEDIA_HOSTS: [&str; 2] = ["cdn.discordapp.com", "media.discordapp.net"];

/// Why a download failed. It never mentions the URL, which carries Discord's signature.
#[derive(Debug, PartialEq, Eq)]
pub enum FetchError {
    /// The URL, or a redirect, pointed somewhere other than Discord's media hosts.
    NotDiscord,
    /// The file was larger than allowed.
    TooLarge,
    /// The host answered with an unsuccessful status.
    Status(u16),
    /// The deadline passed.
    Timeout,
    /// The connection or the disk failed.
    Io(String),
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotDiscord => write!(formatter, "it isn't hosted by Discord"),
            Self::TooLarge => write!(formatter, "it's larger than allowed"),
            Self::Status(status) => write!(formatter, "Discord answered with status {status}"),
            Self::Timeout => write!(formatter, "the download timed out"),
            Self::Io(error) => write!(formatter, "the download failed: {error}"),
        }
    }
}

/// Checks that a URL is one of Discord's media links: HTTPS on the default port, no credentials,
/// and a Discord media host or external image proxy.
pub fn is_discord_media_url(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };

    let is_proxy = host
        .strip_prefix("images-ext-")
        .and_then(|rest| rest.strip_suffix(".discordapp.net"))
        .is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        });

    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (MEDIA_HOSTS.contains(&host) || is_proxy)
}

/// Downloads media over one shared connection pool.
#[derive(Clone)]
pub struct Fetcher {
    client: reqwest::Client,
    check: fn(&Url) -> bool,
}

impl Fetcher {
    /// Creates a fetcher that only reaches Discord's media hosts.
    pub fn new() -> Self {
        Self::with_check(is_discord_media_url)
    }

    /// Creates a fetcher with another URL check, so tests can reach a local server.
    pub fn with_check(check: fn(&Url) -> bool) -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .expect("the HTTP client's settings are valid");

        Self { client, check }
    }

    /// Requests a URL, following up to three redirects that each pass the check.
    async fn open(
        &self,
        url: &str,
        range: Option<&Range<u64>>,
    ) -> Result<reqwest::Response, FetchError> {
        let mut location = Url::parse(url).map_err(|_| FetchError::NotDiscord)?;

        for _ in 0..=MAX_REDIRECTS {
            if !(self.check)(&location) {
                return Err(FetchError::NotDiscord);
            }

            let mut request = self.client.get(location.clone());
            if let Some(range) = range {
                request = request.header(
                    header::RANGE,
                    format!("bytes={}-{}", range.start, range.end - 1),
                );
            }

            let response = request
                .send()
                .await
                .map_err(|error| FetchError::Io(without_url(error)))?;
            if !response.status().is_redirection() {
                return Ok(response);
            }

            let next = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or(FetchError::Status(response.status().as_u16()))?;
            location = location.join(next).map_err(|_| FetchError::NotDiscord)?;
        }

        Err(FetchError::NotDiscord)
    }

    /// Downloads into a file, starting at `range.start` in both the remote file and the local
    /// one, so separate ranges of one file can be written into the same local copy.
    ///
    /// Without a range, a file over `cap` fails. With one, the download stops at the range's end,
    /// whether or not the host honoured it.
    ///
    /// # Errors
    ///
    /// Returns an error when the URL isn't Discord's, the host fails, the file is too large, or
    /// the deadline passes.
    pub async fn to_file(
        &self,
        url: &str,
        path: &Path,
        cap: u64,
        range: Option<Range<u64>>,
        deadline: Instant,
    ) -> Result<(), FetchError> {
        tokio::time::timeout_at(deadline, async {
            let response = self.open(url, range.as_ref()).await?;
            let status = response.status();

            if !status.is_success() {
                return Err(FetchError::Status(status.as_u16()));
            }

            let start = match (&range, status) {
                (Some(range), StatusCode::PARTIAL_CONTENT) => range.start,
                // A host that ignored the range sent the file from its start.
                (Some(range), _) if range.start > 0 => {
                    return Err(FetchError::Status(status.as_u16()));
                }
                _ => 0,
            };

            let limit = range
                .as_ref()
                .map_or(cap, |range| (range.end - range.start).min(cap));

            if range.is_none() && response.content_length().is_some_and(|length| length > cap) {
                return Err(FetchError::TooLarge);
            }

            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                // A whole download replaces the file; a range is written into it.
                .truncate(range.is_none())
                .open(path)
                .await
                .map_err(io_error)?;

            file.seek(std::io::SeekFrom::Start(start))
                .await
                .map_err(io_error)?;

            let mut body = response.bytes_stream();
            let mut written = 0u64;

            while let Some(chunk) = body.next().await {
                let chunk = chunk.map_err(|error| FetchError::Io(without_url(error)))?;
                let room = limit - written;

                if chunk.len() as u64 > room {
                    file.write_all(&chunk[..room as usize])
                        .await
                        .map_err(io_error)?;

                    if range.is_none() {
                        return Err(FetchError::TooLarge);
                    }
                    break;
                }

                file.write_all(&chunk).await.map_err(io_error)?;
                written += chunk.len() as u64;
            }

            file.flush().await.map_err(io_error)?;

            Ok(())
        })
        .await
        .map_err(|_| FetchError::Timeout)?
    }

    /// Downloads a whole file into memory, trying once more when Discord's CDN briefly fails.
    ///
    /// # Errors
    ///
    /// Returns an error when the URL isn't Discord's, the host fails, the file is over `cap` or
    /// empty, or the deadline passes.
    pub async fn to_memory(
        &self,
        url: &str,
        cap: u64,
        deadline: Instant,
    ) -> Result<Vec<u8>, FetchError> {
        tokio::time::timeout_at(deadline, async {
            let mut response = self.open(url, None).await?;

            if is_retried(response.status()) {
                drop(response);
                tokio::time::sleep(RETRY_DELAY).await;
                response = self.open(url, None).await?;
            }

            let status = response.status();
            if !status.is_success() {
                return Err(FetchError::Status(status.as_u16()));
            }
            if response.content_length().is_some_and(|length| length > cap) {
                return Err(FetchError::TooLarge);
            }

            let mut body = response.bytes_stream();
            let mut bytes = Vec::new();

            while let Some(chunk) = body.next().await {
                let chunk = chunk.map_err(|error| FetchError::Io(without_url(error)))?;

                if (bytes.len() + chunk.len()) as u64 > cap {
                    return Err(FetchError::TooLarge);
                }
                bytes.extend_from_slice(&chunk);
            }

            if bytes.is_empty() {
                return Err(FetchError::Io("the file was empty".to_owned()));
            }

            Ok(bytes)
        })
        .await
        .map_err(|_| FetchError::Timeout)?
    }
}

/// Whether a status is worth one more try: the CDN can briefly miss a file that was just
/// uploaded, or be overloaded.
fn is_retried(status: StatusCode) -> bool {
    matches!(status.as_u16(), 404 | 408 | 429) || status.is_server_error()
}

/// Describes a request failure without the URL, which carries Discord's signature.
fn without_url(error: reqwest::Error) -> String {
    error.without_url().to_string()
}

/// Describes a disk failure.
fn io_error(error: std::io::Error) -> FetchError {
    FetchError::Io(error.to_string())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    /// A canned response: status line and headers, then a body.
    #[derive(Clone)]
    pub struct Reply {
        pub head: String,
        pub body: Arc<Vec<u8>>,
    }

    impl Reply {
        pub fn ok(body: Vec<u8>) -> Self {
            Self {
                head: format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                ),
                body: Arc::new(body),
            }
        }
    }

    /// A local HTTP server that answers each request with `respond(request_head)` and records
    /// the requests it saw.
    pub async fn serve(
        respond: impl Fn(&str) -> Reply + Send + Sync + 'static,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let respond = Arc::new(respond);
        let record = seen.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };

                let respond = respond.clone();
                let record = record.clone();

                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0; 4096];

                    while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                        match socket.read(&mut buffer).await {
                            Ok(0) | Err(_) => return,
                            Ok(read) => request.extend_from_slice(&buffer[..read]),
                        }
                    }

                    let head = String::from_utf8_lossy(&request).into_owned();
                    let reply = respond(&head);

                    record.lock().unwrap().push(head);
                    let _ = socket.write_all(reply.head.as_bytes()).await;

                    for chunk in reply.body.chunks(64 * 1024) {
                        if socket.write_all(chunk).await.is_err() {
                            return;
                        }
                    }

                    let _ = socket.shutdown().await;
                });
            }
        });

        (address, seen)
    }

    pub fn local(url: &Url) -> bool {
        url.host_str() == Some("127.0.0.1")
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(10)
    }

    #[test]
    fn rejects_other_hosts() {
        let check = |url: &str| is_discord_media_url(&Url::parse(url).unwrap());

        assert!(check(
            "https://cdn.discordapp.com/attachments/1/2/a.png?ex=1"
        ));
        assert!(check("https://media.discordapp.net/a.png"));
        assert!(check("https://images-ext-1.discordapp.net/external/x"));
        assert!(check("https://cdn.discordapp.com:443/a.png"));

        assert!(!check("http://cdn.discordapp.com/a.png"));
        assert!(!check("https://cdn.discordapp.com:8443/a.png"));
        assert!(!check("https://user:pass@cdn.discordapp.com/a.png"));
        assert!(!check("https://evil.com/a.png"));
        assert!(!check("https://cdn.discordapp.com.evil.com/a.png"));
        assert!(!check("https://images-ext-x.discordapp.net/a.png"));
        assert!(!check("https://images-ext-.discordapp.net/a.png"));
    }

    #[tokio::test]
    async fn refuses_redirect_off_discord() {
        let (address, seen) = serve(|_| Reply {
            head: "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest\r\nContent-Length: 0\r\n\r\n".into(),
            body: Arc::new(Vec::new()),
        })
        .await;
        let fetcher = Fetcher::with_check(local);

        let result = fetcher
            .to_memory(&format!("{address}/a"), 1024, soon())
            .await;

        assert_eq!(result, Err(FetchError::NotDiscord));
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn follows_redirects_on_allowed_hosts() {
        let (address, _) = serve(|head| {
            if head.starts_with("GET /a ") {
                Reply {
                    head: "HTTP/1.1 302 Found\r\nLocation: /b\r\nContent-Length: 0\r\n\r\n".into(),
                    body: Arc::new(Vec::new()),
                }
            } else {
                Reply::ok(b"picture".to_vec())
            }
        })
        .await;

        let fetcher = Fetcher::with_check(local);

        let body = fetcher
            .to_memory(&format!("{address}/a"), 1024, soon())
            .await;

        assert_eq!(body.as_deref(), Ok(&b"picture"[..]));
    }

    #[tokio::test]
    async fn stops_at_byte_cap() {
        let (address, _) = serve(|_| Reply {
            // No length: the body runs until the connection closes.
            head: "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".into(),
            body: Arc::new(vec![7; 2 * 1024 * 1024]),
        })
        .await;

        let fetcher = Fetcher::with_check(local);
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("file");

        let result = fetcher
            .to_file(&format!("{address}/a"), &path, 1024 * 1024, None, soon())
            .await;

        assert_eq!(result.unwrap_err(), FetchError::TooLarge);
        assert!(std::fs::metadata(&path).unwrap().len() <= 1024 * 1024);

        let memory = fetcher
            .to_memory(&format!("{address}/a"), 1024 * 1024, soon())
            .await;
        assert_eq!(memory, Err(FetchError::TooLarge));
    }

    #[tokio::test]
    async fn refuses_declared_oversize_without_reading() {
        let (address, _) = serve(|_| Reply::ok(vec![1; 4096])).await;
        let fetcher = Fetcher::with_check(local);

        let result = fetcher
            .to_memory(&format!("{address}/a"), 1024, soon())
            .await;

        assert_eq!(result, Err(FetchError::TooLarge));
    }

    #[tokio::test]
    async fn sends_range_and_writes_at_its_offset() {
        let (address, seen) = serve(|_| Reply {
            head: "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 100-103/5000\r\nContent-Length: 4\r\n\r\n".into(),
            body: Arc::new(b"moov".to_vec()),
        })
        .await;
        let fetcher = Fetcher::with_check(local);
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("file");

        fetcher
            .to_file(&format!("{address}/a"), &path, 1024, Some(100..104), soon())
            .await
            .unwrap();

        assert!(
            seen.lock().unwrap()[0]
                .to_lowercase()
                .contains("range: bytes=100-103")
        );

        let written = std::fs::read(&path).unwrap();
        assert_eq!(written.len(), 104);
        assert_eq!(&written[100..], b"moov");
    }

    #[tokio::test]
    async fn stops_at_range_end_when_the_host_ignores_it() {
        let (address, _) = serve(|_| Reply::ok(vec![3; 10_000])).await;
        let fetcher = Fetcher::with_check(local);
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("file");

        fetcher
            .to_file(
                &format!("{address}/a"),
                &path,
                1_000,
                Some(0..1_000),
                soon(),
            )
            .await
            .unwrap();

        assert_eq!(std::fs::metadata(&path).unwrap().len(), 1_000);
    }

    #[tokio::test]
    async fn reports_failed_statuses() {
        let (address, seen) = serve(|_| Reply {
            head: "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".into(),
            body: Arc::new(Vec::new()),
        })
        .await;
        let fetcher = Fetcher::with_check(local);

        let result = fetcher
            .to_memory(&format!("{address}/a"), 1024, soon())
            .await;

        assert_eq!(result, Err(FetchError::Status(404)));

        // A 404 right after upload can be the CDN catching up, so it's tried twice.
        assert_eq!(seen.lock().unwrap().len(), 2);
    }
}
