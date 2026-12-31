//! What the services share: log lines, settings from the environment, their sockets, and reading
//! Discord's events.

pub mod environment;
mod listen;
pub mod log;
pub mod protocol;
pub mod stream;
#[cfg(feature = "testing")]
pub mod testing;

pub use listen::{Address, Connection, connect, listen};

/// Waits for Ctrl+C or, on Unix, SIGTERM.
pub async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};

        let mut terminate = signal(SignalKind::terminate()).expect("failed to listen for SIGTERM");

        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }

    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
