//! Listens for the core over TCP, for hosts where it can't share a socket file with this service,
//! such as Railway. Every connection must open with the shared SERVICE_TOKEN: a 4-byte big-endian
//! length, then the token. Anything else is dropped before a single request is read.

use std::{future::Future, io, sync::Arc, time::Duration};
use tokio::{
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
    time::timeout,
};

use crate::log::{info, warning};

/// How long a new connection has to send the token.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Reads SERVICE_TOKEN, which must be 32 to 1024 bytes long.
fn service_token() -> io::Result<Arc<[u8]>> {
    let token = std::env::var("SERVICE_TOKEN").unwrap_or_default();

    if !(32..=1024).contains(&token.len()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "listening over TCP needs SERVICE_TOKEN, 32 to 1024 bytes long",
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

/// Accepts connections on `address` and hands each one that opens with the token to `serve`.
pub async fn listen<Serve, Served>(address: &str, serve: Serve) -> io::Result<()>
where
    Serve: Fn(TcpStream) -> Served + Clone + Send + 'static,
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
                    serve(stream).await;
                }
                _ => warning!(
                    "Refused a TCP connection from {peer} that didn't send the service token."
                ),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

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
