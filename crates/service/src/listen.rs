//! Connects the core with the other services: over a local socket, or over TCP for hosts where it can't share a socket
//! file with the service, such as Railway.
//!
//! Every TCP connection must open with the shared SERVICE_TOKEN: a 4-byte big-endian length, then
//! the token. Anything else is dropped before a single request is read.

use std::{
    future::Future,
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

use crate::{environment, info, warning};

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
