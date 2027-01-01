//! The core's socket: request checks, and the frame and print handlers.
//!
//! The core is trusted, but its requests carry URLs and limits taken from Discord messages, so every
//! bound is checked again here.

use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use serde::de::DeserializeOwned;
use serde_bytes::ByteBuf;
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
};
use url::Url;

use repaint_service::{
    info,
    protocol::{
        ERROR_INTERNAL, ERROR_INVALID_REQUEST, ERROR_OVERLOADED, Frame, OP_PING, RESPONSE_ERROR,
        RESPONSE_OFFSET, encode_frame, media::*, read_frame,
    },
    warning,
};

use crate::{
    fetch::is_discord_media_url,
    frames::{self, FrameDeps, Item, Limits, Source},
};

/// The longest URL accepted.
const MAX_URL_LENGTH: usize = 2_048;

/// The most bytes the core may allow one file.
const MAX_BYTES: u64 = 100 * 1024 * 1024;

/// The most frames one item, or one request, may produce.
const MAX_FRAMES: usize = 16;

/// How many requests may be answered at once, per item read at once, before more are refused.
const REQUESTS_PER_READ: usize = 8;

/// What every handler needs.
#[derive(Clone)]
pub struct Context {
    pub deps: FrameDeps,
    /// Requests being answered now.
    pub in_flight: Arc<AtomicUsize>,
    /// How many may be answered at once before more are refused as overloaded.
    pub max_in_flight: usize,
}

impl Context {
    /// Creates the context, allowing [`REQUESTS_PER_READ`] requests per concurrent read.
    pub fn new(deps: FrameDeps, frame_concurrency: usize) -> Self {
        Self {
            deps,
            in_flight: Arc::new(AtomicUsize::new(0)),
            max_in_flight: frame_concurrency * REQUESTS_PER_READ,
        }
    }
}

/// A handler's failure, sent back as an error frame.
#[derive(Debug)]
struct Failure {
    code: u16,
    message: String,
}

impl Failure {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: ERROR_INVALID_REQUEST,
            message: message.into(),
        }
    }
}

/// Serves one core connection, logging when it opens and closes.
pub async fn serve<Stream>(stream: Stream, context: Context)
where
    Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    info!("The core connected.");

    match handle_connection(stream, context).await {
        Ok(()) => info!("The core disconnected."),
        Err(error) => warning!("A connection from the core closed with an error: {error}."),
    }
}

/// Serves one connection until the core closes it. Each request is answered in its own task, so a
/// slow video doesn't hold up the requests behind it.
pub async fn handle_connection<Stream>(stream: Stream, context: Context) -> io::Result<()>
where
    Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (responses, mut outgoing) = mpsc::channel::<Vec<u8>>(256);
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = outgoing.recv().await {
            writer.write_all(&frame).await?;
        }

        Ok::<(), io::Error>(())
    });

    while let Some(request) = read_frame(&mut reader).await? {
        let context = context.clone();
        let responses = responses.clone();

        tokio::spawn(async move {
            let reply = answer(&request, &context).await;
            let error = |code, message: &str| {
                encode_frame(RESPONSE_ERROR, request.request_id, &(code, message))
            };

            // A reply too large to send still gets an answer, so the core doesn't wait it out.
            let frame = match reply {
                Ok(frame) => {
                    frame.or_else(|_| error(ERROR_INTERNAL, "The reply couldn't be sent."))
                }
                Err(failure) => {
                    if failure.code != ERROR_OVERLOADED {
                        warning!(
                            "Refused a {} request: {}",
                            operation_name(request.opcode),
                            failure.message
                        );
                    }
                    error(failure.code, &failure.message)
                }
            };

            if let Ok(frame) = frame {
                let _ = responses.send(frame).await;
            }
        });
    }

    drop(responses);

    writer_task.await.map_err(io::Error::other)??;

    Ok(())
}

/// Answers one request with its encoded reply.
async fn answer(request: &Frame, context: &Context) -> Result<io::Result<Vec<u8>>, Failure> {
    let Frame {
        opcode,
        request_id,
        payload,
    } = request;
    let response = opcode.wrapping_add(RESPONSE_OFFSET);

    match *opcode {
        OP_PING => Ok(encode_frame(response, *request_id, &(VERSION,))),
        OP_FRAMES => {
            let (items, limits) = check_frames(decode(payload)?)?;
            let _slot = InFlight::take(context)?;
            let prepared = frames::prepare(items, limits, &context.deps).await;
            let frames = prepared.frames.into_iter().map(ByteBuf::from).collect();

            Ok(encode_frame(
                response,
                *request_id,
                &FramesReply(frames, prepared.unchecked),
            ))
        }
        OP_PRINT => {
            let PrintRequest(url, max_bytes, timeout_ms) = decode(payload)?;
            check_url(&url)?;
            check_range("maxBytes", max_bytes, 1, MAX_BYTES)?;
            check_range("timeoutMs", timeout_ms, 1_000, 30_000)?;

            let _slot = InFlight::take(context)?;
            let print = frames::print(
                &url,
                max_bytes,
                Duration::from_millis(timeout_ms),
                &context.deps,
            )
            .await
            .map_err(|message| Failure {
                code: ERROR_INTERNAL,
                message,
            })?;

            Ok(encode_frame(response, *request_id, &print))
        }
        opcode => Err(Failure::invalid(format!(
            "Opcode {opcode} isn't one this service answers."
        ))),
    }
}

/// A slot among the requests answered at once, given back when dropped.
struct InFlight(Arc<AtomicUsize>);

impl InFlight {
    /// Takes a slot, or refuses the request when every slot is taken.
    fn take(context: &Context) -> Result<Self, Failure> {
        let taken = context.in_flight.fetch_add(1, Ordering::AcqRel);

        if taken >= context.max_in_flight {
            context.in_flight.fetch_sub(1, Ordering::AcqRel);
            return Err(Failure {
                code: ERROR_OVERLOADED,
                message: "The media service is reading as much media as it can.".to_owned(),
            });
        }

        Ok(Self(context.in_flight.clone()))
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Checks a frames request against every bound, and turns it into items and limits.
fn check_frames(
    FramesRequest(items, limits): FramesRequest,
) -> Result<(Vec<Item>, Limits), Failure> {
    let FrameLimits(max_bytes, max_frames, max_frames_total, max_edge, item_timeout_ms) = limits;

    if items.is_empty() || items.len() > MAX_ITEMS {
        return Err(Failure::invalid(format!(
            "A request must name 1 to {MAX_ITEMS} pieces of media."
        )));
    }

    check_range("maxBytes", max_bytes, 1, MAX_BYTES)?;
    check_range("maxFrames", max_frames as u64, 1, MAX_FRAMES as u64)?;
    check_range(
        "maxFramesTotal",
        max_frames_total as u64,
        1,
        MAX_FRAMES as u64,
    )?;
    check_range("maxEdge", u64::from(max_edge), 128, 2_048)?;
    check_range("itemTimeoutMs", item_timeout_ms, 1_000, 60_000)?;

    let items = items
        .into_iter()
        .map(|(url, source, size)| {
            check_url(&url)?;

            let source = match source.as_str() {
                "attachment" => Source::Attachment,
                "embed" => Source::Embed,
                "sticker" => Source::Sticker,
                "emoji" => Source::Emoji,
                _ => {
                    return Err(Failure::invalid(format!(
                        "{source:?} isn't a media source."
                    )));
                }
            };

            Ok(Item { url, source, size })
        })
        .collect::<Result<_, _>>()?;

    Ok((
        items,
        Limits {
            max_bytes,
            max_frames,
            max_frames_total,
            max_edge,
            item_timeout: Duration::from_millis(item_timeout_ms),
        },
    ))
}

/// Checks that a URL is one of Discord's media links.
fn check_url(url: &str) -> Result<(), Failure> {
    let is_allowed =
        url.len() <= MAX_URL_LENGTH && Url::parse(url).is_ok_and(|url| is_discord_media_url(&url));

    if is_allowed {
        Ok(())
    } else {
        Err(Failure::invalid("Only Discord's media can be read."))
    }
}

/// Checks that a number is within its bounds.
fn check_range(name: &str, value: u64, minimum: u64, maximum: u64) -> Result<(), Failure> {
    if (minimum..=maximum).contains(&value) {
        Ok(())
    } else {
        Err(Failure::invalid(format!(
            "{name} must be between {minimum} and {maximum}."
        )))
    }
}

/// Names a request for logs.
fn operation_name(opcode: u8) -> &'static str {
    match opcode {
        OP_PING => "ping",
        OP_FRAMES => "frames",
        OP_PRINT => "print",
        _ => "unknown",
    }
}

/// Decodes a request's payload.
fn decode<Value: DeserializeOwned>(payload: &[u8]) -> Result<Value, Failure> {
    rmp_serde::from_slice(payload)
        .map_err(|error| Failure::invalid(format!("The request is invalid: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frames::tests::deps;
    use serde::Serialize;
    use serde::de::DeserializeOwned;
    use tokio::io::AsyncReadExt;
    use tokio::io::DuplexStream;

    async fn connect() -> DuplexStream {
        let (client, server) = tokio::io::duplex(1024 * 1024);
        tokio::spawn(handle_connection(server, Context::new(deps(), 4)));
        client
    }

    async fn call<Reply: DeserializeOwned>(
        stream: &mut DuplexStream,
        opcode: u8,
        payload: &impl Serialize,
    ) -> (u8, Reply) {
        let payload = rmp_serde::to_vec(payload).unwrap();
        stream.write_u32(5 + payload.len() as u32).await.unwrap();
        stream.write_u8(opcode).await.unwrap();
        stream.write_u32(7).await.unwrap();
        stream.write_all(&payload).await.unwrap();

        let size = stream.read_u32().await.unwrap() as usize;
        let mut frame = vec![0; size];
        stream.read_exact(&mut frame).await.unwrap();

        assert_eq!(u32::from_be_bytes(frame[1..5].try_into().unwrap()), 7);

        (frame[0], rmp_serde::from_slice(&frame[5..]).unwrap())
    }

    fn frames_request(
        items: Vec<(&str, &str, Option<u64>)>,
        limits: (u64, usize, usize, u32, u64),
    ) -> impl Serialize {
        let items: Vec<(String, String, Option<u64>)> = items
            .into_iter()
            .map(|(url, source, size)| (url.to_owned(), source.to_owned(), size))
            .collect();
        (items, limits)
    }

    const LIMITS: (u64, usize, usize, u32, u64) = (1024 * 1024, 4, 4, 512, 10_000);
    const URL: &str = "https://cdn.discordapp.com/attachments/1/2/a.png";

    #[tokio::test]
    async fn ping_version() {
        let mut stream = connect().await;
        let (opcode, (version,)): (u8, (u8,)) = call(&mut stream, OP_PING, &()).await;

        assert_eq!(opcode, OP_PING + RESPONSE_OFFSET);
        assert_eq!(version, VERSION);
    }

    async fn expect_invalid(request: impl Serialize) {
        let mut stream = connect().await;
        let (opcode, (code, _)): (u8, (u16, String)) = call(&mut stream, OP_FRAMES, &request).await;

        assert_eq!(opcode, RESPONSE_ERROR);
        assert_eq!(code, ERROR_INVALID_REQUEST);
    }

    #[tokio::test]
    async fn rejects_111_items() {
        expect_invalid(frames_request(vec![(URL, "attachment", None); 111], LIMITS)).await;
    }

    #[tokio::test]
    async fn rejects_no_items() {
        expect_invalid(frames_request(vec![], LIMITS)).await;
    }

    #[tokio::test]
    async fn rejects_non_discord_url() {
        expect_invalid(frames_request(
            vec![("https://evil.com/a.png", "attachment", None)],
            LIMITS,
        ))
        .await;
        expect_invalid(frames_request(
            vec![("http://169.254.169.254/", "attachment", None)],
            LIMITS,
        ))
        .await;
    }

    #[tokio::test]
    async fn rejects_unknown_source() {
        expect_invalid(frames_request(vec![(URL, "profile", None)], LIMITS)).await;
    }

    #[tokio::test]
    async fn rejects_limits_out_of_range() {
        expect_invalid(frames_request(
            vec![(URL, "attachment", None)],
            (1024, 4, 4, 64, 10_000),
        ))
        .await;
        expect_invalid(frames_request(
            vec![(URL, "attachment", None)],
            (1024, 17, 4, 512, 10_000),
        ))
        .await;
        expect_invalid(frames_request(
            vec![(URL, "attachment", None)],
            (200 * 1024 * 1024, 4, 4, 512, 10_000),
        ))
        .await;
        expect_invalid(frames_request(
            vec![(URL, "attachment", None)],
            (1024, 4, 4, 512, 120_000),
        ))
        .await;
    }

    #[tokio::test]
    async fn rejects_print_outside_discord() {
        let mut stream = connect().await;
        let (opcode, (code, _)): (u8, (u16, String)) = call(
            &mut stream,
            OP_PRINT,
            &("https://evil.com/a.png", 1024, 5_000),
        )
        .await;

        assert_eq!(opcode, RESPONSE_ERROR);
        assert_eq!(code, ERROR_INVALID_REQUEST);
    }

    #[tokio::test]
    async fn oversized_frame_closes() {
        let (mut client, server) = tokio::io::duplex(1024);
        let connection = tokio::spawn(handle_connection(server, Context::new(deps(), 4)));

        client.write_u32(64 * 1024 * 1024).await.unwrap();

        assert!(connection.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn refuses_when_overloaded() {
        let (mut client, server) = tokio::io::duplex(1024 * 1024);
        let context = Context::new(deps(), 4);
        context
            .in_flight
            .store(context.max_in_flight, Ordering::Relaxed);
        tokio::spawn(handle_connection(server, context));

        let request = frames_request(vec![(URL, "attachment", None)], LIMITS);
        let (opcode, (code, _)): (u8, (u16, String)) = call(&mut client, OP_FRAMES, &request).await;

        assert_eq!(opcode, RESPONSE_ERROR);
        assert_eq!(code, ERROR_OVERLOADED);
    }
}
