//! Requests to the media service, which reads pictures and videos in a sandbox.

use std::time::Duration;

use repaint_service::{
    Address,
    protocol::media::{
        FrameLimits, FramesReply, FramesRequest, OP_FRAMES, OP_PRINT, PrintRequest, VERSION,
    },
};

use crate::socket::{RequestError, Socket};

/// How long reading a message's media may take.
const FRAMES_TIMEOUT: Duration = Duration::from_secs(45);

/// How much longer a fingerprint may take than its download.
const PRINT_MARGIN: Duration = Duration::from_secs(5);

/// The media service. Unlike the relay, Repaint works without it: it's only connected to when
/// something needs it.
pub struct Media {
    socket: Socket,
}

impl Media {
    pub fn new() -> Self {
        Self {
            socket: Socket::new("media service", Address::read("media"), VERSION),
        }
    }

    /// Reads media into JPEGs.
    ///
    /// # Arguments
    ///
    /// * `items` - Each item's Discord URL, its source (`attachment`, `embed`, `sticker` or
    ///   `emoji`), and its size if it's known.
    pub async fn frames(
        &self,
        items: Vec<(String, String, Option<u64>)>,
        limits: FrameLimits,
    ) -> Result<FramesReply, RequestError> {
        let request = FramesRequest(items, limits);
        self.socket
            .request(OP_FRAMES, &request, FRAMES_TIMEOUT)
            .await
    }

    /// Makes a picture's fingerprint, or none when it can't be read as one.
    pub async fn print(
        &self,
        url: String,
        max_bytes: u64,
        patience: Duration,
    ) -> Result<Option<String>, RequestError> {
        let request = PrintRequest(url, max_bytes, patience.as_millis() as u64);
        self.socket
            .request(OP_PRINT, &request, patience + PRINT_MARGIN)
            .await
    }
}
