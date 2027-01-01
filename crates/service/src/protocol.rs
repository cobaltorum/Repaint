//! How the core talks to the relay and the media service.
//!
//! Each frame is a 4-byte big-endian length, then a 1-byte opcode, a 4-byte request ID, and a
//! MessagePack payload. A reply has its request's ID and its opcode plus [`RESPONSE_OFFSET`], or
//! [`RESPONSE_ERROR`] with a code and a message.

use std::{
    future::Future,
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use serde::Serialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

use crate::{environment, info, warning};

/// Every service answers this with its protocol version, as `[version]`.
pub const OP_PING: u8 = 1;

pub const RESPONSE_OFFSET: u8 = 128;
pub const RESPONSE_ERROR: u8 = 255;

pub const ERROR_INVALID_REQUEST: u16 = 1;
pub const ERROR_OVERLOADED: u16 = 3;
pub const ERROR_INTERNAL: u16 = 4;

/// The largest frame either side sends.
const MAXIMUM_FRAME_SIZE: usize = 32 * 1024 * 1024;

/// The opcode and request ID in front of a payload.
const HEADER_SIZE: usize = 5;

/// A request or reply.
#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    pub opcode: u8,
    pub request_id: u32,
    pub payload: Vec<u8>,
}

/// Reads the next frame, or none once the other side closed the connection.
///
/// # Errors
///
/// Returns an error when the connection breaks or what arrives isn't a frame.
pub async fn read_frame(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<Frame>> {
    let size = match stream.read_u32().await {
        Ok(size) => size as usize,
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    };
    if !(HEADER_SIZE..=MAXIMUM_FRAME_SIZE).contains(&size) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "received an invalid frame size",
        ));
    }

    let opcode = stream.read_u8().await?;
    let request_id = stream.read_u32().await?;
    let mut payload = vec![0; size - HEADER_SIZE];
    stream.read_exact(&mut payload).await?;

    Ok(Some(Frame {
        opcode,
        request_id,
        payload,
    }))
}

/// Encodes a frame. Structs become maps, so fields can be added to them later.
///
/// # Errors
///
/// Returns an error when the payload is too large to send.
pub fn encode_frame(opcode: u8, request_id: u32, payload: &impl Serialize) -> io::Result<Vec<u8>> {
    let payload = rmp_serde::to_vec_named(payload).map_err(io::Error::other)?;
    let size = HEADER_SIZE + payload.len();
    if size > MAXIMUM_FRAME_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the frame is too large",
        ));
    }

    let mut frame = Vec::with_capacity(size + 4);
    frame.extend_from_slice(&(size as u32).to_be_bytes());
    frame.push(opcode);
    frame.extend_from_slice(&request_id.to_be_bytes());
    frame.extend_from_slice(&payload);

    Ok(frame)
}

// Connects the core with the other services: over a local socket, or over TCP for hosts where it can't share a socket
// file with the service, such as Railway.
//
// Every TCP connection must open with the shared SERVICE_TOKEN: a 4-byte big-endian length, then
// the token. Anything else is dropped before a single request is read.

/// An open connection from the core.
pub trait Connection: AsyncRead + AsyncWrite + Send + Unpin {}

impl<Stream: AsyncRead + AsyncWrite + Send + Unpin> Connection for Stream {}

/// Where a service listens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Address {
    Tcp(String),
    /// A Unix socket's path, or a Windows named pipe's.
    Local(PathBuf),
}

impl Address {
    /// Reads a service's address: `<NAME>_TCP`, or `<NAME>_SOCKET`, or its usual local socket.
    pub fn read(name: &str) -> Self {
        let variable = name.to_uppercase();

        if let Some(address) = environment::text(&format!("{variable}_TCP")) {
            return Self::Tcp(address);
        }

        let default = if cfg!(windows) {
            format!(r"\\.\pipe\repaint-{name}")
        } else {
            format!("/run/repaint/{name}.sock")
        };
        let path = environment::text(&format!("{variable}_SOCKET"));

        Self::Local(path.unwrap_or(default).into())
    }
}

/// Connects to a service.
///
/// # Errors
///
/// Returns an error when the service isn't there, or SERVICE_TOKEN is missing for TCP.
pub async fn connect(address: &Address) -> io::Result<Box<dyn Connection>> {
    match address {
        Address::Tcp(address) => {
            let token = service_token()?;
            let mut stream = TcpStream::connect(address).await?;
            stream.set_nodelay(true)?;
            stream.write_u32(token.len() as u32).await?;
            stream.write_all(&token).await?;
            Ok(Box::new(stream))
        }
        #[cfg(unix)]
        Address::Local(path) => Ok(Box::new(tokio::net::UnixStream::connect(path).await?)),
        #[cfg(windows)]
        Address::Local(path) => {
            let pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(path)?;
            Ok(Box::new(pipe))
        }
    }
}

/// Accepts connections and hands each one to `serve`, until listening fails.
///
/// # Errors
///
/// Returns an error when the address can't be used, or SERVICE_TOKEN is missing for TCP.
pub async fn listen<Served>(
    address: Address,
    serve: impl Fn(Box<dyn Connection>) -> Served + Clone + Send + 'static,
) -> io::Result<()>
where
    Served: Future<Output = ()> + Send + 'static,
{
    match address {
        Address::Tcp(address) => listen_over_tcp(&address, serve).await,
        Address::Local(path) => listen_locally(&path, serve).await,
    }
}

/// How long a new connection has to send the token.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Reads SERVICE_TOKEN, which must be 32 to 1024 bytes long.
fn service_token() -> io::Result<Arc<[u8]>> {
    let token = std::env::var("SERVICE_TOKEN").unwrap_or_default();

    if !(32..=1024).contains(&token.len()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "TCP between the services needs SERVICE_TOKEN, 32 to 1024 bytes long",
        ));
    }

    Ok(token.into_bytes().into())
}

/// Reads the token a connection opens with and checks it in constant time.
async fn has_token(stream: &mut TcpStream, token: &[u8]) -> io::Result<bool> {
    let length = stream.read_u32().await? as usize;

    if length != token.len() {
        return Ok(false);
    }

    let mut received = vec![0; length];
    stream.read_exact(&mut received).await?;

    Ok(received
        .iter()
        .zip(token)
        .fold(0, |difference, (a, b)| difference | (a ^ b))
        == 0)
}

async fn listen_over_tcp<Served>(
    address: &str,
    serve: impl Fn(Box<dyn Connection>) -> Served + Clone + Send + 'static,
) -> io::Result<()>
where
    Served: Future<Output = ()> + Send + 'static,
{
    let token = service_token()?;
    let listener = TcpListener::bind(address).await?;
    info!("Listening for the core on {address} over TCP.");

    loop {
        let (mut stream, peer) = listener.accept().await?;
        let token = token.clone();
        let serve = serve.clone();

        tokio::spawn(async move {
            match timeout(HANDSHAKE_TIMEOUT, has_token(&mut stream, &token)).await {
                Ok(Ok(true)) => {
                    let _ = stream.set_nodelay(true);
                    serve(Box::new(stream)).await;
                }
                _ => warning!(
                    "Refused a TCP connection from {peer} that didn't send the service token."
                ),
            }
        });
    }
}

#[cfg(unix)]
async fn listen_locally<Served>(
    path: &Path,
    serve: impl Fn(Box<dyn Connection>) -> Served,
) -> io::Result<()>
where
    Served: Future<Output = ()> + Send + 'static,
{
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use tokio::net::UnixListener;

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if let Ok(metadata) = std::fs::symlink_metadata(path) {
        if !metadata.file_type().is_socket() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("{} is taken by a file that isn't a socket", path.display()),
            ));
        }

        std::fs::remove_file(path)?;
    }

    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))?;
    info!("Listening for the core on {}.", path.display());

    loop {
        let (stream, _) = listener.accept().await?;
        tokio::spawn(serve(Box::new(stream)));
    }
}

#[cfg(windows)]
async fn listen_locally<Served>(
    path: &Path,
    serve: impl Fn(Box<dyn Connection>) -> Served,
) -> io::Result<()>
where
    Served: Future<Output = ()> + Send + 'static,
{
    use tokio::net::windows::named_pipe::ServerOptions;

    info!("Listening for the core on {}.", path.display());

    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(path)?;

    loop {
        server.connect().await?;
        let connected = server;
        // Create the next instance before serving this one, so a client never finds no pipe.
        server = ServerOptions::new().create(path)?;

        tokio::spawn(serve(Box::new(connected)));
    }
}

/// What the media service answers.
pub mod media {
    use serde::{Deserialize, Serialize};
    use serde_bytes::ByteBuf;

    /// The version the core checks when it connects. Raise it when a request changes.
    pub const VERSION: u8 = 1;

    /// Reads media into pictures.
    pub const OP_FRAMES: u8 = 2;
    /// Makes a picture's fingerprint, as `Option<String>`.
    pub const OP_PRINT: u8 = 3;

    /// The most media one frames request may name.
    pub const MAX_ITEMS: usize = 110;

    /// The media, each with its URL, source and size, and the limits.
    #[derive(Debug, Deserialize, Serialize)]
    pub struct FramesRequest(pub Vec<(String, String, Option<u64>)>, pub FrameLimits);

    /// Limits on reading media, sent in this order.
    #[derive(Clone, Copy, Debug, Deserialize, Serialize)]
    pub struct FrameLimits(
        /// The largest download.
        pub u64,
        /// The most frames from one item.
        pub usize,
        /// The most frames in all.
        pub usize,
        /// A frame's longest edge, in pixels.
        pub u32,
        /// How long one item may take, in milliseconds.
        pub u64,
    );

    /// The JPEGs, and how many items weren't fully read.
    #[derive(Debug, Deserialize, Serialize)]
    pub struct FramesReply(pub Vec<ByteBuf>, pub u32);

    /// The URL, the largest download, and how long it may take in milliseconds.
    #[derive(Debug, Deserialize, Serialize)]
    pub struct PrintRequest(pub String, pub u64, pub u64);
}

/// What the relay answers about stored messages. IDs are sent as text and times in milliseconds
/// since 1970.
pub mod messages {
    use serde::{Deserialize, Serialize};

    /// The version the core checks when it connects. Raise it when a request changes.
    pub const VERSION: u8 = 1;

    pub const OP_INSERT: u8 = 2;
    pub const OP_GET: u8 = 3;
    pub const OP_RECENT_BY_AUTHOR: u8 = 4;
    pub const OP_SEARCH_BY_AUTHOR: u8 = 5;
    pub const OP_UPDATE_CONTENT: u8 = 6;
    pub const OP_MARK_DELETED: u8 = 7;
    pub const OP_DELETE_EXPIRED: u8 = 8;
    pub const OP_USAGE: u8 = 9;
    pub const OP_CLEANUP: u8 = 10;
    pub const OP_SET_FULL: u8 = 11;
    pub const OP_TAKE_ACTIVE_GUILDS: u8 = 12;
    pub const OP_SEARCH_CHANNEL: u8 = 13;

    /// The type Discord gives a message reference that forwards rather than replies.
    pub const FORWARD_REFERENCE: u8 = 1;

    /// Introduces forwarded text in what's stored.
    const FORWARDED_LABEL: &str = "[Forwarded message]";

    /// Gets a message's own text, followed by the text of anything it forwards. Discord sends an
    /// empty string for a message without text, for which this is none.
    pub fn message_text<'a>(
        own: Option<&'a str>,
        forwarded: impl IntoIterator<Item = &'a str>,
    ) -> Option<String> {
        let forwarded = forwarded
            .into_iter()
            .filter(|content| !content.is_empty())
            .map(|content| format!("{FORWARDED_LABEL}\n{content}"));
        let own = own.filter(|content| !content.is_empty()).map(str::to_owned);
        let parts: Vec<_> = own.into_iter().chain(forwarded).collect();
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    }

    /// A stored message as the core receives it.
    #[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
    pub struct StoredMessage {
        pub id: String,
        pub guild_id: String,
        pub author_id: String,
        pub channel_id: String,
        pub sticker_id: Option<String>,
        pub created_at: i64,
        pub reference_id: Option<String>,
        pub attachment_urls: String,
        pub embeds: String,
        pub components: String,
        pub content: Option<String>,
        pub deleted: bool,
        /// 1 when the embeds and components are as Discord sent them.
        pub format: u8,
        pub author_bot: bool,
    }

    /// A server's message usage and storage events.
    #[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Usage {
        pub bytes: i64,
        pub oldest_created_at: Option<i64>,
        pub cleanup_cutoff: Option<i64>,
        pub full_since: Option<i64>,
        pub full_until: Option<i64>,
    }

    /// What a storage cleanup removed.
    #[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CleanupResult {
        pub deleted_count: usize,
        pub freed_bytes: i64,
        pub remaining_bytes: i64,
        pub is_target_reached: bool,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn check(sent: &[u8], token: &[u8]) -> bool {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut server, _) = listener.accept().await.unwrap();

        client.write_u32(sent.len() as u32).await.unwrap();
        client.write_all(sent).await.unwrap();

        has_token(&mut server, token).await.unwrap()
    }

    #[tokio::test]
    async fn accepts_only_the_exact_token() {
        let token = [7; 32];

        assert!(check(&token, &token).await);
        assert!(!check(&[8; 32], &token).await);
        assert!(!check(&[7; 31], &token).await);
    }
}
