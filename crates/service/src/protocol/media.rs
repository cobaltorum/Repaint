//! What the media service answers.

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
