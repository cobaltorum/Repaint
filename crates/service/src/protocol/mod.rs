//! How the core talks to the relay and the media service.
//!
//! Each frame is a 4-byte big-endian length, then a 1-byte opcode, a 4-byte request ID, and a
//! MessagePack payload. A reply has its request's ID and its opcode plus [`RESPONSE_OFFSET`], or
//! [`RESPONSE_ERROR`] with a code and a message.

pub mod media;
pub mod messages;

use std::io;

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt};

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
