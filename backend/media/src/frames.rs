//! Turning media into JPEG frames for AI Auto Moderation, and avatars into prints.
//!
//! The bytes are never decoded in this process. Still images go to this binary's own decode
//! worker (`repaint-media --decode`), and animations and video go to ffmpeg, both through
//! [`crate::sandbox`]. Only the small JPEGs they write are read back here, to tile emojis into
//! sheets and to fingerprint avatars.
//!
//! A file that can't be read, or doesn't fit, is counted as unchecked, never as clean.

use std::{
    ffi::OsString,
    io::Cursor,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::Duration,
};

use image::{
    AnimationDecoder, DynamicImage, ImageDecoder, ImageReader, RgbImage, codecs::jpeg::JpegEncoder,
    codecs::webp::WebPDecoder, imageops::FilterType,
};
use tokio::{sync::Semaphore, time::Instant};

use repaint_service::warning;

use crate::{
    fetch::Fetcher,
    formats::{self, Format, PRINT_HEIGHT, PRINT_WIDTH},
    sandbox::{self, SandboxError},
};

/// The size of one emoji in a sheet.
pub const EMOJI_TILE: u32 = 128;

/// The shortest edge a scanned frame may have. Jev refuses pictures with an edge of 256 or less, and
/// takes them at 300.
const MIN_EDGE: u32 = 300;

/// The grey emojis and prints are flattened onto, so transparent ones neither vanish on white nor
/// on black.
pub const GREY: [u8; 3] = [128, 128, 128];

/// The background other transparent pictures are flattened onto.
pub const WHITE: [u8; 3] = [255, 255, 255];

/// The JPEG quality frames are written at.
const FRAME_QUALITY: u8 = 80;

/// The most pixels a picture may declare before it's refused without being decoded.
const MAX_PIXELS: u64 = 50_000_000;

/// The widest or tallest picture the decoder accepts.
const MAX_DIMENSION: u32 = 16_384;

/// The most memory the decoder may allocate for one picture.
const MAX_ALLOCATION: u64 = 512 * 1024 * 1024;

/// The most frames of an animated WebP that are considered.
const MAX_ANIMATION_FRAMES: usize = 1_000;

/// The largest file ffmpeg or the worker may write while reading frames.
const FRAME_OUTPUT_BYTES: u64 = 64 * 1024 * 1024;

/// The edge of the picture a print is read from.
const PRINT_EDGE: u32 = 128;

/// What stderr starts with when the worker refuses a picture outright, so ffmpeg isn't tried next.
const REFUSED: &str = "refused";

/// How one piece of media is read.
#[derive(Clone, Copy, Debug)]
pub struct FrameOptions {
    pub max_frames: usize,
    pub max_edge: u32,
    pub background: [u8; 3],
    pub timeout: Duration,
}

/// Where a piece of media came from in the message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Attachment,
    Embed,
    Sticker,
    Emoji,
}

/// One piece of media the core asks about.
#[derive(Clone, Debug)]
pub struct Item {
    pub url: String,
    pub source: Source,
    /// The size Discord reported, when it did.
    pub size: Option<u64>,
}

/// The limits the core sets for one request.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_bytes: u64,
    pub max_frames: usize,
    pub max_frames_total: usize,
    pub max_edge: u32,
    pub item_timeout: Duration,
}

/// A request's frames, and how many items weren't fully read.
#[derive(Debug, Default)]
pub struct Prepared {
    pub frames: Vec<Vec<u8>>,
    pub unchecked: u32,
}

/// What reading frames shares between requests.
#[derive(Clone)]
pub struct FrameDeps {
    pub fetcher: Fetcher,
    /// How many items are read at once, across every request.
    pub limit: Arc<Semaphore>,
    /// This binary, run as the decode worker.
    pub worker: PathBuf,
}

/// Runs the decode worker: `--decode <input> <max_frames> <max_edge> <background> <out_dir>`.
///
/// Writes `frame-<index>.jpg` into the output folder and exits with 0, or prints why it couldn't
/// to standard error and exits with 1.
pub fn decode_main(args: &[String]) -> ExitCode {
    let result = (|| {
        let [input, max_frames, max_edge, background, out_dir] = args else {
            return Err(
                "usage: --decode <input> <max_frames> <max_edge> <background> <out_dir>".to_owned(),
            );
        };

        let max_frames = max_frames.parse().map_err(|_| "invalid frame count")?;
        let max_edge = max_edge.parse().map_err(|_| "invalid edge")?;
        let background = parse_hex(background).ok_or("invalid background")?;
        let bytes = std::fs::read(input).map_err(|error| error.to_string())?;

        for (index, frame) in decode_frames(&bytes, max_frames, max_edge, background)?
            .iter()
            .enumerate()
        {
            std::fs::write(Path::new(out_dir).join(format!("frame-{index}.jpg")), frame)
                .map_err(|error| error.to_string())?;
        }

        Ok::<_, String>(())
    })();

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

/// Reads a colour such as `808080`.
fn parse_hex(value: &str) -> Option<[u8; 3]> {
    let value = u32::from_str_radix(value, 16)
        .ok()
        .filter(|_| value.len() == 6)?;
    let [_, red, green, blue] = value.to_be_bytes();

    Some([red, green, blue])
}

/// Writes a colour such as `808080`.
fn to_hex([red, green, blue]: [u8; 3]) -> String {
    format!("{red:02x}{green:02x}{blue:02x}")
}

/// The decoder limits every picture is read under.
fn decode_limits() -> image::Limits {
    let mut limits = image::Limits::default();

    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_ALLOCATION);
    limits
}

/// Opens a picture for decoding, refusing one whose header declares too many pixels.
fn open(bytes: &[u8]) -> Result<ImageReader<Cursor<&[u8]>>, String> {
    let open = || {
        let mut reader = ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|error| error.to_string())?;
        reader.limits(decode_limits());
        Ok::<_, String>(reader)
    };

    let (width, height) = open()?
        .into_dimensions()
        .map_err(|error| format!("{REFUSED}: {error}"))?;

    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(format!(
            "{REFUSED}: {width}x{height} is more pixels than allowed"
        ));
    }

    open()
}

/// Counts an animated WebP's frames from its chunk list, without decoding any.
fn webp_frame_count(bytes: &[u8]) -> usize {
    let mut offset = 12;
    let mut frames = 0;

    while let Some(header) = bytes.get(offset..offset + 8) {
        let size = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;

        if &header[..4] == b"ANMF" {
            frames += 1;
        }

        // Chunks are padded to an even length.
        offset = offset
            .saturating_add(8)
            .saturating_add(size)
            .saturating_add(size & 1);
    }

    frames
}

/// Resizes a picture to fit inside `max_edge`, never enlarging it, flattens it onto the background,
/// and encodes it as a JPEG.
fn to_jpeg(picture: DynamicImage, max_edge: u32, background: [u8; 3]) -> Result<Vec<u8>, String> {
    let picture = if picture.width() > max_edge || picture.height() > max_edge {
        picture.resize(max_edge, max_edge, FilterType::Lanczos3)
    } else {
        picture
    };

    encode_jpeg(&flatten(&picture, background), FRAME_QUALITY)
}

/// Flattens a picture's transparency onto a background colour.
pub fn flatten(picture: &DynamicImage, background: [u8; 3]) -> RgbImage {
    let rgba = picture.to_rgba8();

    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [red, green, blue, alpha] = rgba.get_pixel(x, y).0;
        let blend = |channel: u8, under: u8| {
            ((u16::from(channel) * u16::from(alpha) + u16::from(under) * (255 - u16::from(alpha)))
                / 255) as u8
        };

        image::Rgb([
            blend(red, background[0]),
            blend(green, background[1]),
            blend(blue, background[2]),
        ])
    })
}

/// Centres a frame on grey when it's too small for Jev to accept. One that can't be read back is
/// left as it is.
fn pad_small(frame: Vec<u8>) -> Vec<u8> {
    let Ok((width, height)) =
        ImageReader::with_format(Cursor::new(&frame), image::ImageFormat::Jpeg).into_dimensions()
    else {
        return frame;
    };

    if width >= MIN_EDGE && height >= MIN_EDGE {
        return frame;
    }

    let Ok(picture) = image::load_from_memory_with_format(&frame, image::ImageFormat::Jpeg) else {
        return frame;
    };

    let mut canvas =
        RgbImage::from_pixel(width.max(MIN_EDGE), height.max(MIN_EDGE), image::Rgb(GREY));
    let left = (canvas.width() - width) / 2;
    let top = (canvas.height() - height) / 2;

    image::imageops::overlay(
        &mut canvas,
        &picture.to_rgb8(),
        i64::from(left),
        i64::from(top),
    );

    encode_jpeg(&canvas, FRAME_QUALITY).unwrap_or(frame)
}

/// Encodes a picture as a JPEG.
pub fn encode_jpeg(picture: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();

    JpegEncoder::new_with_quality(&mut bytes, quality)
        .encode_image(picture)
        .map_err(|error| error.to_string())?;

    Ok(bytes)
}

/// Decodes a still picture under the decoder limits, turned upright by its EXIF orientation.
///
/// # Errors
///
/// Returns an error when the picture is too large or can't be decoded.
pub fn decode_still(bytes: &[u8]) -> Result<DynamicImage, String> {
    let mut decoder = open(bytes)?
        .into_decoder()
        .map_err(|error| error.to_string())?;
    let orientation = decoder.orientation().map_err(|error| error.to_string())?;
    let mut picture = DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;

    picture.apply_orientation(orientation);
    Ok(picture)
}

/// Reads up to `max_frames` frames from a still or animated picture, already resized and
/// flattened, as JPEGs.
///
/// # Errors
///
/// Returns an error when the picture is too large or can't be decoded.
pub fn decode_frames(
    bytes: &[u8],
    max_frames: usize,
    max_edge: u32,
    background: [u8; 3],
) -> Result<Vec<Vec<u8>>, String> {
    let reader = open(bytes)?;

    if reader.format() == Some(image::ImageFormat::WebP) {
        let mut decoder =
            WebPDecoder::new(Cursor::new(bytes)).map_err(|error| error.to_string())?;

        if decoder.has_animation() {
            decoder
                .set_limits(decode_limits())
                .map_err(|error| error.to_string())?;

            let count = webp_frame_count(bytes).clamp(1, MAX_ANIMATION_FRAMES);
            let wanted = formats::pick_frame_indexes(count, max_frames);
            let last = wanted.last().copied().unwrap_or(0);
            let mut frames = Vec::with_capacity(wanted.len());

            // Each frame is drawn over the last, so every one up to the last wanted is decoded.
            for (index, frame) in decoder.into_frames().take(last + 1).enumerate() {
                let frame = frame.map_err(|error| error.to_string())?;

                if wanted.contains(&index) {
                    frames.push(to_jpeg(
                        DynamicImage::ImageRgba8(frame.into_buffer()),
                        max_edge,
                        background,
                    )?);
                }
            }

            return Ok(frames);
        }
    }

    drop(reader);

    Ok(vec![to_jpeg(decode_still(bytes)?, max_edge, background)?])
}

/// Reads a file's frames in a sandboxed child.
///
/// # Errors
///
/// Returns an error when the child fails or runs out of time.
pub async fn extract(
    worker: &Path,
    input: &Path,
    format: Format,
    options: FrameOptions,
) -> Result<Vec<Vec<u8>>, SandboxError> {
    let deadline = Instant::now() + options.timeout;

    if !format.requires_ffmpeg() {
        match extract_with_worker(worker, input, options).await {
            Ok(frames) => return Ok(frames),
            Err(SandboxError::Failed { stderr, .. }) if !stderr.starts_with(REFUSED) => {
                // Discord displays some slightly broken pictures the decoder refuses; ffmpeg is
                // more forgiving.
            }
            Err(error) => return Err(error),
        }
    }

    extract_with_ffmpeg(input, format, options, deadline).await
}

/// The time left before a deadline, at least a moment so a child still starts and fails cleanly.
fn remaining(deadline: Instant) -> Duration {
    deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(50))
}

/// Reads frames with the decode worker.
async fn extract_with_worker(
    worker: &Path,
    input: &Path,
    options: FrameOptions,
) -> Result<Vec<Vec<u8>>, SandboxError> {
    let output = tempfile::tempdir_in(input.parent().unwrap_or(Path::new(".")))
        .map_err(SandboxError::Spawn)?;
    let args: Vec<OsString> = vec![
        "--decode".into(),
        input.into(),
        options.max_frames.to_string().into(),
        options.max_edge.to_string().into(),
        to_hex(options.background).into(),
        output.path().into(),
    ];

    sandbox::run(
        worker,
        &args,
        sandbox::Limits {
            timeout: options.timeout,
            output_bytes: FRAME_OUTPUT_BYTES,
        },
    )
    .await?;

    read_frames(output.path(), options.max_frames).await
}

/// Reads frames with ffmpeg: one run seeks each input separately, so it jumps straight to every
/// moment instead of decoding the whole file.
async fn extract_with_ffmpeg(
    input: &Path,
    format: Format,
    options: FrameOptions,
    deadline: Instant,
) -> Result<Vec<Vec<u8>>, SandboxError> {
    let duration = probe_duration(input, format, deadline)
        .await
        .unwrap_or(f64::NAN);
    let timestamps = formats::pick_timestamps(duration, options.max_frames);
    let output = tempfile::tempdir_in(input.parent().unwrap_or(Path::new(".")))
        .map_err(SandboxError::Spawn)?;
    let edge = options.max_edge;
    let scale =
        format!("scale=w=min({edge}\\,iw):h=min({edge}\\,ih):force_original_aspect_ratio=decrease");

    // One filter and encoder thread each: by default ffmpeg starts one per core, and on a large
    // machine their stacks alone outgrow the sandbox's address space.
    let mut args: Vec<OsString> = vec!["-nostdin".into(), "-filter_threads".into(), "1".into()];

    for timestamp in &timestamps {
        args.extend(["-ss".into(), format!("{timestamp:.3}").into()]);
        args.extend(sandbox::ffmpeg_input(format.demuxer(), input));
    }

    for index in 0..timestamps.len() {
        args.extend(
            [
                "-map".into(),
                format!("{index}:v:0").into(),
                "-frames:v".into(),
                "1".into(),
                "-vf".into(),
                scale.clone().into(),
                "-threads".into(),
                "1".into(),
                "-q:v".into(),
                "3".into(),
            ]
            .into_iter()
            .chain([output
                .path()
                .join(format!("frame-{index}.jpg"))
                .into_os_string()]),
        );
    }

    sandbox::run(
        "ffmpeg",
        &args,
        sandbox::Limits {
            timeout: remaining(deadline),
            output_bytes: FRAME_OUTPUT_BYTES,
        },
    )
    .await?;

    read_frames(output.path(), timestamps.len()).await
}

/// Reads a file's duration in seconds with ffprobe.
pub async fn probe_duration(input: &Path, format: Format, deadline: Instant) -> Option<f64> {
    let mut args = sandbox::ffmpeg_input(format.demuxer(), input);
    args.extend(
        [
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ]
        .map(OsString::from),
    );

    let output = sandbox::run(
        "ffprobe",
        &args,
        sandbox::Limits {
            timeout: remaining(deadline),
            output_bytes: 0,
        },
    )
    .await
    .ok()?;

    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .ok()
        .filter(|duration: &f64| duration.is_finite())
}

/// Reads the frames a child wrote, in order, skipping any it couldn't produce.
async fn read_frames(directory: &Path, count: usize) -> Result<Vec<Vec<u8>>, SandboxError> {
    let mut frames = Vec::new();

    for index in 0..count {
        if let Ok(frame) = tokio::fs::read(directory.join(format!("frame-{index}.jpg"))).await {
            frames.push(frame);
        }
    }

    Ok(frames)
}

/// Tiles emojis into square sheets, as many per sheet as fit in `max_edge`.
///
/// # Returns
///
/// The sheets, and how many emojis they hold.
pub fn emoji_sheets(tiles: &[Vec<u8>], max_edge: u32, max_sheets: usize) -> (Vec<Vec<u8>>, usize) {
    let columns = (max_edge / EMOJI_TILE).max(1) as usize;
    let per_sheet = columns * columns;
    let mut sheets = Vec::new();
    let mut used = 0;

    for batch in tiles.chunks(per_sheet).take(max_sheets) {
        let width = batch.len().min(columns) as u32 * EMOJI_TILE;
        let height = batch.len().div_ceil(columns) as u32 * EMOJI_TILE;
        let mut sheet = RgbImage::from_pixel(width, height, image::Rgb(GREY));

        for (index, tile) in batch.iter().enumerate() {
            // Tiles are this service's own small JPEGs; one that won't load leaves a grey gap.
            let Ok(tile) = image::load_from_memory_with_format(tile, image::ImageFormat::Jpeg)
            else {
                continue;
            };

            let tile = tile.to_rgb8();
            let center = |size: u32| (EMOJI_TILE - size.min(EMOJI_TILE)) / 2;
            let left = (index % columns) as u32 * EMOJI_TILE + center(tile.width());
            let top = (index / columns) as u32 * EMOJI_TILE + center(tile.height());

            image::imageops::overlay(&mut sheet, &tile, i64::from(left), i64::from(top));
        }

        let mut bytes = Vec::new();

        if JpegEncoder::new_with_quality(&mut bytes, FRAME_QUALITY)
            .encode_image(&sheet)
            .is_ok()
        {
            sheets.push(bytes);
            used += batch.len();
        }
    }

    (sheets, used)
}

/// Reads a request's media into frames, within its limits.
pub async fn prepare(items: Vec<Item>, limits: Limits, deps: &FrameDeps) -> Prepared {
    let reads = items.iter().map(|item| read_item(item, limits, deps));
    let results = futures_util::future::join_all(reads).await;
    let mut prepared = Prepared::default();
    let mut tiles = Vec::new();

    for (item, frames) in items.iter().zip(results) {
        match frames {
            None => prepared.unchecked += 1,
            Some(mut frames) if item.source == Source::Emoji => tiles.push(frames.swap_remove(0)),
            Some(frames) => {
                let room = limits
                    .max_frames_total
                    .saturating_sub(prepared.frames.len());

                // An item that's only partly seen counts as not fully checked.
                if frames.len() > room {
                    prepared.unchecked += 1;
                }

                prepared.frames.extend(frames.into_iter().take(room));
            }
        }
    }

    if !tiles.is_empty() {
        let room = limits
            .max_frames_total
            .saturating_sub(prepared.frames.len());
        let (sheets, used) = emoji_sheets(&tiles, limits.max_edge, room);

        prepared.frames.extend(sheets);
        prepared.unchecked += (tiles.len() - used) as u32;
    }

    prepared.frames = prepared.frames.into_iter().map(pad_small).collect();

    prepared
}

/// Downloads and reads one item, or returns None when it can't be read.
async fn read_item(item: &Item, limits: Limits, deps: &FrameDeps) -> Option<Vec<Vec<u8>>> {
    if item.size.is_some_and(|size| size > limits.max_bytes) {
        return None;
    }

    let _permit = deps.limit.acquire().await.ok()?;
    let is_emoji = item.source == Source::Emoji;
    let options = FrameOptions {
        // One frame of an emoji is enough to tell what it is.
        max_frames: if is_emoji { 1 } else { limits.max_frames },
        max_edge: if is_emoji {
            EMOJI_TILE
        } else {
            limits.max_edge
        },
        background: if is_emoji { GREY } else { WHITE },
        timeout: limits.item_timeout,
    };

    match read_url(&item.url, limits.max_bytes, options, deps).await {
        Ok(frames) if !frames.is_empty() => Some(frames),
        Ok(_) => None,
        Err(error) => {
            warning!("Could not read frames from a piece of media: {error}.");
            None
        }
    }
}

/// Downloads a file and reads its frames.
async fn read_url(
    url: &str,
    max_bytes: u64,
    options: FrameOptions,
    deps: &FrameDeps,
) -> Result<Vec<Vec<u8>>, String> {
    let deadline = Instant::now() + options.timeout;
    let bytes = deps
        .fetcher
        .to_memory(url, max_bytes, deadline)
        .await
        .map_err(|error| error.to_string())?;
    let format = formats::detect(&bytes)
        .filter(|format| format.is_frame_format())
        .ok_or("its format isn't one that can be read")?;
    let directory = tempfile::tempdir().map_err(|error| error.to_string())?;
    let input = directory.path().join("input");

    tokio::fs::write(&input, &bytes)
        .await
        .map_err(|error| error.to_string())?;
    drop(bytes);

    let options = FrameOptions {
        timeout: remaining(deadline),
        ..options
    };

    extract(&deps.worker, &input, format, options)
        .await
        .map_err(|error| format!("reading its {format:?} data failed: {error}"))
}

/// Fingerprints a picture, such as an avatar, so near-copies can be found.
///
/// # Returns
///
/// The print, or None when the picture is too plain to compare.
///
/// # Errors
///
/// Returns an error when the picture can't be downloaded or read.
pub async fn print(
    url: &str,
    max_bytes: u64,
    timeout: Duration,
    deps: &FrameDeps,
) -> Result<Option<String>, String> {
    let _permit = deps
        .limit
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let options = FrameOptions {
        max_frames: 1,
        max_edge: PRINT_EDGE,
        background: GREY,
        timeout,
    };

    let frames = read_url(url, max_bytes, options, deps).await?;
    let frame = frames.first().ok_or("the picture could not be read")?;
    let picture = image::load_from_memory_with_format(frame, image::ImageFormat::Jpeg)
        .map_err(|error| error.to_string())?
        .to_luma8();
    let small = image::imageops::resize(
        &picture,
        PRINT_WIDTH as u32,
        PRINT_HEIGHT as u32,
        FilterType::Triangle,
    );

    let pixels: [u8; PRINT_WIDTH * PRINT_HEIGHT] = small
        .into_raw()
        .try_into()
        .map_err(|_| "the picture could not be shrunk")?;

    Ok(formats::dhash(&pixels))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::fetch::tests::{Reply, local, serve};
    use std::process::Command;

    /// The built binary, run as the worker. The test script builds it before testing.
    pub fn worker() -> PathBuf {
        let name = if cfg!(windows) {
            "repaint-media.exe"
        } else {
            "repaint-media"
        };
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/debug")
            .join(name)
    }

    pub fn deps() -> FrameDeps {
        FrameDeps {
            fetcher: Fetcher::with_check(local),
            limit: Arc::new(Semaphore::new(4)),
            worker: worker(),
        }
    }

    fn options(max_frames: usize, max_edge: u32) -> FrameOptions {
        FrameOptions {
            max_frames,
            max_edge,
            background: WHITE,
            timeout: Duration::from_secs(20),
        }
    }

    pub fn png(width: u32, height: u32) -> Vec<u8> {
        let picture = RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, 90])
        });
        let mut bytes = Vec::new();
        DynamicImage::ImageRgb8(picture)
            .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
            .unwrap();
        bytes
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = !0u32;
        for byte in bytes {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }

        !crc
    }

    fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut bytes = (data.len() as u32).to_be_bytes().to_vec();
        let mut crc_input = kind.to_vec();
        crc_input.extend_from_slice(data);
        bytes.extend_from_slice(&crc_input);
        bytes.extend_from_slice(&crc32(&crc_input).to_be_bytes());
        bytes
    }

    /// A PNG whose header declares a size its data doesn't hold.
    fn declared_png(width: u32, height: u32) -> Vec<u8> {
        let mut header = width.to_be_bytes().to_vec();
        header.extend_from_slice(&height.to_be_bytes());
        header.extend_from_slice(&[8, 2, 0, 0, 0]);

        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend(chunk(b"IHDR", &header));

        // A tiny zlib stream of zeros; decoding all of it would take gigabytes.
        bytes.extend(chunk(
            b"IDAT",
            &[0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01],
        ));
        bytes.extend(chunk(b"IEND", &[]));

        bytes
    }

    fn ffmpeg(args: &[&str], output: &Path) {
        let status = Command::new("ffmpeg")
            .args(["-v", "error", "-y"])
            .args(args)
            .arg(output)
            .status()
            .expect("ffmpeg is installed where these tests run");
        assert!(status.success());
    }

    pub fn test_video(directory: &Path, name: &str, seconds: u32, extra: &[&str]) -> PathBuf {
        let path = directory.join(name);
        let source = format!("testsrc=duration={seconds}:size=320x240:rate=25");
        let mut args = vec!["-f", "lavfi", "-i", &source, "-pix_fmt", "yuv420p"];
        args.extend_from_slice(extra);
        ffmpeg(&args, &path);
        path
    }

    async fn frames_of(
        bytes: &[u8],
        format: Format,
        options: FrameOptions,
    ) -> Result<Vec<Vec<u8>>, SandboxError> {
        let directory = tempfile::tempdir().unwrap();
        let input = directory.path().join("input");
        std::fs::write(&input, bytes).unwrap();
        extract(&worker(), &input, format, options).await
    }

    fn dimensions(jpeg: &[u8]) -> (u32, u32) {
        image::load_from_memory(jpeg)
            .unwrap()
            .to_rgb8()
            .dimensions()
    }

    #[tokio::test]
    async fn still_png_one_frame() {
        let frames = frames_of(&png(4000, 10), Format::Png, options(4, 512))
            .await
            .unwrap();

        assert_eq!(frames.len(), 1);
        assert_eq!(dimensions(&frames[0]).0, 512);
    }

    #[test]
    fn small_pictures_are_not_enlarged() {
        let frames = decode_frames(&png(40, 30), 1, 512, WHITE).unwrap();

        assert_eq!(dimensions(&frames[0]), (40, 30));
    }

    #[tokio::test]
    async fn refuses_huge_header() {
        let started = std::time::Instant::now();
        let result = frames_of(
            &declared_png(100_000, 100_000),
            Format::Png,
            options(1, 512),
        )
        .await;

        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn bomb_png_refused() {
        let result = frames_of(&declared_png(30_000, 30_000), Format::Png, options(1, 512)).await;

        match result {
            Err(SandboxError::Failed { stderr, .. }) => {
                assert!(stderr.starts_with(REFUSED), "{stderr}")
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn gif_many_frames_bounded() {
        use image::{Delay, Frame, RgbaImage, codecs::gif::GifEncoder};

        let mut bytes = Vec::new();
        {
            let mut encoder = GifEncoder::new(&mut bytes);
            let frames = (0..100_000u32).map(|index| {
                let pixel = image::Rgba([(index % 256) as u8, 0, 0, 255]);
                Frame::from_parts(
                    RgbaImage::from_pixel(1, 1, pixel),
                    0,
                    0,
                    Delay::from_numer_denom_ms(10, 1),
                )
            });

            encoder.encode_frames(frames).unwrap();
        }

        let started = std::time::Instant::now();
        let result = frames_of(&bytes, Format::Gif, options(4, 512)).await;

        assert!(started.elapsed() < Duration::from_secs(21));

        if let Ok(frames) = result {
            assert!(frames.len() <= 4);
        }
    }

    #[tokio::test]
    async fn video_frames() {
        let directory = tempfile::tempdir().unwrap();
        let video = test_video(directory.path(), "video.mp4", 10, &[]);

        let frames = extract(&worker(), &video, Format::Mp4, options(4, 128))
            .await
            .unwrap();

        assert_eq!(frames.len(), 4);
        assert!(dimensions(&frames[0]).0 <= 128);
    }

    #[tokio::test]
    async fn fake_hls_refused() {
        let mut bytes = b"\0\0\0\x18ftypisom".to_vec();
        bytes.extend_from_slice(
            b"\n#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n",
        );

        let result = frames_of(&bytes, formats::detect(&bytes).unwrap(), options(1, 512)).await;

        assert!(result.map(|frames| frames.is_empty()).unwrap_or(true));
    }

    #[tokio::test]
    async fn truncated_webm() {
        let directory = tempfile::tempdir().unwrap();
        let video = test_video(
            directory.path(),
            "video.webm",
            4,
            &["-c:v", "libvpx-vp9", "-b:v", "200k"],
        );

        let mut bytes = std::fs::read(&video).unwrap();
        bytes.truncate(bytes.len() / 2);

        // Either some frames or a failure; never a hang or a panic.
        let _ = frames_of(&bytes, Format::Webm, options(4, 512)).await;
    }

    #[test]
    fn tiles_emojis_into_sheets() {
        let tile = decode_frames(&png(128, 128), 1, EMOJI_TILE, GREY)
            .unwrap()
            .remove(0);
        let tiles = vec![tile; 5];

        let (sheets, used) = emoji_sheets(&tiles, 256, 1);

        assert_eq!(used, 4);
        assert_eq!(sheets.len(), 1);
        assert_eq!(dimensions(&sheets[0]), (256, 256));
    }

    #[tokio::test]
    async fn emoji_and_partial() {
        let picture = Arc::new(png(64, 64));
        let (address, _) = serve(move |_| Reply::ok(picture.as_ref().clone())).await;
        let directory = tempfile::tempdir().unwrap();
        let video =
            Arc::new(std::fs::read(test_video(directory.path(), "video.mp4", 4, &[])).unwrap());
        let (video_address, _) = serve(move |_| Reply::ok(video.as_ref().clone())).await;

        let item = |url: &str, source| Item {
            url: url.to_owned(),
            source,
            size: None,
        };
        let items = vec![
            item(&format!("{video_address}/v"), Source::Attachment),
            item(&format!("{address}/e1"), Source::Emoji),
            item(&format!("{address}/e2"), Source::Emoji),
            item(&format!("{address}/e3"), Source::Emoji),
        ];

        let limits = Limits {
            max_bytes: 10 * 1024 * 1024,
            max_frames: 4,
            max_frames_total: 4,
            max_edge: 512,
            item_timeout: Duration::from_secs(20),
        };

        let prepared = prepare(items, limits, &deps()).await;

        // The video fills every slot, so the emojis have no room left.
        assert_eq!(prepared.frames.len(), 4);
        assert_eq!(prepared.unchecked, 3);
    }

    #[tokio::test]
    async fn oversized_items_are_unchecked_without_download() {
        let (address, seen) = serve(|_| Reply::ok(png(10, 10))).await;
        let items = vec![Item {
            url: format!("{address}/a"),
            source: Source::Attachment,
            size: Some(5_000),
        }];
        let limits = Limits {
            max_bytes: 1_000,
            max_frames: 1,
            max_frames_total: 1,
            max_edge: 512,
            item_timeout: Duration::from_secs(5),
        };

        let prepared = prepare(items, limits, &deps()).await;

        assert_eq!(prepared.unchecked, 1);
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn prints_detailed_pictures_only() {
        let detailed = Arc::new(png(300, 300));
        let (address, _) = serve(move |_| Reply::ok(detailed.as_ref().clone())).await;

        let print = print(
            &format!("{address}/a"),
            1024 * 1024,
            Duration::from_secs(10),
            &deps(),
        )
        .await;

        assert_eq!(print.unwrap().map(|print| print.len()), Some(16));
    }

    #[tokio::test]
    async fn unreadable_print_fails() {
        let (address, _) = serve(|_| Reply::ok(b"%PDF-1.7 not a picture".to_vec())).await;

        let print = print(
            &format!("{address}/a"),
            1024 * 1024,
            Duration::from_secs(10),
            &deps(),
        )
        .await;

        assert!(print.is_err());
    }
}
