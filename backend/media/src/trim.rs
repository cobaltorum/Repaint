//! Getting an attachment ready to buffer: downloaded whole when it fits the server's limit, and
//! cut down to about that size when it doesn't.
//!
//! - Video, audio, and GIFs keep their first part. ffmpeg copies the streams without decoding them
//!   and stops at a byte budget, so the result plays and costs little CPU.
//! - Still images are re-encoded smaller by the decode worker.
//! - Anything else over the limit is skipped, since a cut-off archive or document is just broken.
//!
//! An oversized file is never downloaded whole: only its first bytes, plus an MP4's index when
//! it sits at the end, about 1.1× the limit at most.

use std::{
    ffi::OsString,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};

use image::imageops::FilterType;
use tokio::time::Instant;

use crate::{
    fetch::{FetchError, Fetcher},
    formats::{self, Format},
    frames,
    sandbox::{self, SandboxError},
};

/// The most bytes of an MP4's index fetched when it sits after the media data.
pub const MAX_MOOV_BYTES: u64 = 16 * 1024 * 1024;

/// How many atom headers are followed past the downloaded head to find the index.
const MAX_ATOM_HOPS: usize = 4;

/// How many bytes are read first to find a file's format.
const SNIFF_BYTES: u64 = 64;

/// The largest still image that's downloaded whole to be re-encoded.
pub const MAX_SHRINK_INPUT: u64 = 128 * 1024 * 1024;

/// How many times a cut is tried with a smaller budget when it lands over the limit.
const CUT_ATTEMPTS: usize = 3;

/// How long ffmpeg, ffprobe, or the worker may take for one step.
const STEP_TIMEOUT: Duration = Duration::from_secs(120);

/// One attachment to buffer.
#[derive(Clone, Debug)]
pub struct Job {
    pub guild_id: String,
    pub attachment_id: String,
    pub url: String,
    /// The size Discord reported.
    pub size: u64,
    /// The largest file the server's tier saves.
    pub max_bytes: u64,
}

impl Job {
    /// Whether the attachment is over the server's limit and has to be cut down.
    pub fn is_oversized(&self) -> bool {
        self.size > self.max_bytes
    }

    /// The most disk the job may use, reserved before it starts.
    pub fn disk_needed(&self) -> u64 {
        if !self.is_oversized() {
            return self.size;
        }

        // The head, or a whole picture to shrink, plus the index and the cut-down copy.
        let input = head_length(self.max_bytes).max(self.size.min(MAX_SHRINK_INPUT));
        input + MAX_MOOV_BYTES + self.max_bytes
    }
}

/// A file ready to upload.
#[derive(Debug)]
pub struct Prepared {
    pub path: PathBuf,
    pub content_type: &'static str,
    /// Stored as `x-amz-meta-<name>`; empty when the file was kept whole.
    pub meta: Vec<(&'static str, String)>,
}

/// Why an attachment isn't buffered.
#[derive(Debug)]
pub enum Skip {
    /// The download failed.
    Fetch(FetchError),
    /// It's over the limit and isn't a format that can be cut down.
    Untrimmable,
    /// It's an MP4 whose index couldn't be found, or is too large to fetch.
    IndexNotFound,
    /// Cutting it down failed, or didn't bring it under the limit.
    TrimFailed(String),
}

impl Skip {
    /// Describes the skip for the log.
    pub fn reason(&self) -> String {
        match self {
            Self::Fetch(error) => error.to_string(),
            Self::Untrimmable => "it's over the limit and its format can't be cut down".to_owned(),
            Self::IndexNotFound => "its index couldn't be found within the limit".to_owned(),
            Self::TrimFailed(error) => format!("cutting it down failed: {error}"),
        }
    }
}

/// The size a trimmed file aims for, leaving room for container overhead.
pub fn target(max_bytes: u64) -> u64 {
    max_bytes * 95 / 100
}

/// How much of an oversized file's start is downloaded.
pub fn head_length(max_bytes: u64) -> u64 {
    (target(max_bytes) * 11).div_ceil(10)
}

/// Where an MP4's index (`moov` atom) is, as far as the downloaded head shows.
#[derive(Debug, PartialEq, Eq)]
pub enum MoovLocation {
    /// It's inside the head.
    InHead,
    /// The next atom header starts past the head, at this offset.
    After(u64),
    /// The atoms don't make sense.
    Unknown,
}

/// Walks an MP4's top-level atoms through the downloaded head.
#[cfg(test)]
pub fn locate_moov(head: &[u8]) -> MoovLocation {
    locate_moov_in(&mut std::io::Cursor::new(head), head.len() as u64)
}

/// Walks the top-level atoms of the first `length` bytes of a file, reading only their headers.
fn locate_moov_in(file: &mut (impl Read + Seek), length: u64) -> MoovLocation {
    let mut offset = 0u64;

    loop {
        if offset.saturating_add(8) > length {
            return MoovLocation::After(offset);
        }

        let mut header = [0; 16];
        let available = (length - offset).min(16) as usize;
        if file.seek(SeekFrom::Start(offset)).is_err()
            || file.read_exact(&mut header[..available]).is_err()
        {
            return MoovLocation::Unknown;
        }

        let Some((kind, size)) = atom_header(&header[..available]) else {
            return MoovLocation::Unknown;
        };
        let end = offset.saturating_add(size);

        if &kind == b"moov" {
            return if end <= length {
                MoovLocation::InHead
            } else {
                MoovLocation::After(offset)
            };
        }
        offset = end;
    }
}

/// Reads an atom's type and size from its header, including a 64-bit size when it has one.
/// Returns None for a header that runs to the file's end or is too small to be real.
fn atom_header(header: &[u8]) -> Option<([u8; 4], u64)> {
    let size = u32::from_be_bytes(header.get(..4)?.try_into().ok()?);
    let kind: [u8; 4] = header.get(4..8)?.try_into().ok()?;
    let size = match size {
        1 => u64::from_be_bytes(header.get(8..16)?.try_into().ok()?),
        size => u64::from(size),
    };

    (size >= 8).then_some((kind, size))
}

/// Downloads an attachment and, when it's over the limit, cuts it down.
///
/// # Errors
///
/// Returns why the attachment won't be buffered.
pub async fn prepare_upload(
    job: &Job,
    directory: &Path,
    fetcher: &Fetcher,
    worker: &Path,
    deadline: Instant,
) -> Result<Prepared, Skip> {
    let input = directory.join("input");

    if !job.is_oversized() {
        fetcher
            .to_file(&job.url, &input, job.max_bytes, None, deadline)
            .await
            .map_err(Skip::Fetch)?;

        let content_type = sniff(&input)
            .await
            .map_or(UNKNOWN_TYPE, Format::content_type);

        return Ok(Prepared {
            path: input,
            content_type,
            meta: Vec::new(),
        });
    }

    // The first bytes say whether the file can be cut down, before its head is downloaded.
    fetcher
        .to_file(
            &job.url,
            &input,
            SNIFF_BYTES,
            Some(0..SNIFF_BYTES.min(job.size)),
            deadline,
        )
        .await
        .map_err(Skip::Fetch)?;

    let format = sniff(&input).await.ok_or(Skip::Untrimmable)?;

    if format.is_still_image() {
        return shrink(job, &input, directory, fetcher, worker, deadline).await;
    }
    if !format.is_trimmable() {
        return Err(Skip::Untrimmable);
    }

    let head = head_length(job.max_bytes).min(job.size);
    fetcher
        .to_file(&job.url, &input, head, Some(0..head), deadline)
        .await
        .map_err(Skip::Fetch)?;

    if matches!(format, Format::Mp4 | Format::Mov | Format::M4a) {
        fetch_index(job, &input, fetcher, deadline).await?;
    }

    cut(job, format, &input, directory, deadline).await
}

/// What a file of an unknown format is stored as, so a browser never runs it as a page.
const UNKNOWN_TYPE: &str = "application/octet-stream";

/// Finds a downloaded file's format from its first bytes.
async fn sniff(path: &Path) -> Option<Format> {
    use tokio::io::AsyncReadExt;

    let mut start = Vec::with_capacity(SNIFF_BYTES as usize);
    tokio::fs::File::open(path)
        .await
        .ok()?
        .take(SNIFF_BYTES)
        .read_to_end(&mut start)
        .await
        .ok()?;
    formats::detect(&start)
}

/// Reads up to 16 bytes of a local file at an offset.
async fn read_at(path: &Path, offset: u64) -> Option<Vec<u8>> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let mut file = tokio::fs::File::open(path).await.ok()?;
    file.seek(std::io::SeekFrom::Start(offset)).await.ok()?;

    let mut header = Vec::with_capacity(16);
    file.take(16).read_to_end(&mut header).await.ok()?;
    Some(header)
}

/// Fetches an MP4's index when it sits after the downloaded head, writing it at its own offset so
/// ffmpeg finds it where the file says it is.
async fn fetch_index(
    job: &Job,
    input: &Path,
    fetcher: &Fetcher,
    deadline: Instant,
) -> Result<(), Skip> {
    let path = input.to_owned();
    let location = tokio::task::spawn_blocking(move || {
        let mut file = std::fs::File::open(&path).ok()?;
        let length = file.metadata().ok()?.len();
        Some(locate_moov_in(&mut file, length))
    })
    .await
    .ok()
    .flatten()
    .unwrap_or(MoovLocation::Unknown);
    let mut offset = match location {
        MoovLocation::InHead => return Ok(()),
        MoovLocation::After(offset) => offset,
        MoovLocation::Unknown => return Err(Skip::IndexNotFound),
    };

    for _ in 0..MAX_ATOM_HOPS {
        if offset.saturating_add(8) > job.size {
            return Err(Skip::IndexNotFound);
        }

        let end = (offset + 16).min(job.size);
        fetcher
            .to_file(&job.url, input, 16, Some(offset..end), deadline)
            .await
            .map_err(Skip::Fetch)?;

        let header = read_at(input, offset).await.ok_or(Skip::IndexNotFound)?;
        let (kind, size) = atom_header(&header).ok_or(Skip::IndexNotFound)?;

        if &kind == b"moov" {
            if size > MAX_MOOV_BYTES || offset.saturating_add(size) > job.size {
                return Err(Skip::IndexNotFound);
            }

            fetcher
                .to_file(&job.url, input, size, Some(offset..offset + size), deadline)
                .await
                .map_err(Skip::Fetch)?;
            return Ok(());
        }

        offset = offset.saturating_add(size);
    }

    Err(Skip::IndexNotFound)
}

/// The time left for a step: its own limit, or less when the job's deadline is nearer.
fn step_timeout(deadline: Instant) -> Duration {
    deadline
        .saturating_duration_since(Instant::now())
        .min(STEP_TIMEOUT)
        .max(Duration::from_millis(50))
}

/// Copies the first part of a video, audio file, or GIF that fits the target, without decoding.
async fn cut(
    job: &Job,
    format: Format,
    input: &Path,
    directory: &Path,
    deadline: Instant,
) -> Result<Prepared, Skip> {
    let mut extension = format.extension();
    let mut budget = target(job.max_bytes);
    let mut output = PathBuf::new();
    let mut size = 0;

    // Muxers finish the packet group they're writing after the budget is reached, so a copy can
    // land somewhat over it; the budget then shrinks by the overshoot and the copy is made again.
    for _ in 0..CUT_ATTEMPTS {
        let mut attempt = run_cut(job, format, input, directory, extension, budget, deadline).await;

        // WebM only holds VP8, VP9, AV1, Vorbis, and Opus; a Matroska file with other codecs looks
        // the same from its first bytes, and keeps its container instead.
        if attempt.is_err() && format == Format::Webm && extension == "webm" {
            extension = "mkv";
            attempt = run_cut(job, format, input, directory, extension, budget, deadline).await;
        }

        output = attempt.map_err(|error| Skip::TrimFailed(error.to_string()))?;
        size = tokio::fs::metadata(&output)
            .await
            .map(|metadata| metadata.len())
            .unwrap_or(0);

        if size <= job.max_bytes {
            break;
        }
        budget = (budget as f64 * job.max_bytes as f64 / size as f64 * 0.95) as u64;
    }

    if size == 0 || size > job.max_bytes {
        return Err(Skip::TrimFailed(format!(
            "the copy came out at {size} bytes"
        )));
    }

    let content_type = match (
        format,
        output.extension().and_then(|extension| extension.to_str()),
    ) {
        (_, Some("mkv")) => "video/x-matroska",
        (Format::Mp4 | Format::Mov, _) => "video/mp4",
        (format, _) => format.content_type(),
    };
    let output_format = sniff(&output).await.unwrap_or(format);
    let mut meta = vec![("original-size", job.size.to_string())];

    if let Some(kept) = frames::probe_duration(&output, output_format, deadline).await {
        meta.push(("kept-seconds", format!("{kept:.3}")));
    }
    if let Some(duration) = frames::probe_duration(input, format, deadline).await {
        meta.push(("duration-seconds", format!("{duration:.3}")));
    }

    Ok(Prepared {
        path: output,
        content_type,
        meta,
    })
}

/// Runs ffmpeg once to copy the first part of a file into a new container.
async fn run_cut(
    job: &Job,
    format: Format,
    input: &Path,
    directory: &Path,
    extension: &str,
    budget: u64,
    deadline: Instant,
) -> Result<PathBuf, SandboxError> {
    let output = directory.join(format!("output.{extension}"));
    let mut args: Vec<OsString> = vec!["-nostdin".into(), "-y".into()];

    args.extend(sandbox::ffmpeg_input(format.demuxer(), input));
    args.extend(
        [
            "-map", "0:v:0?", "-map", "0:a:0?", "-dn", "-sn", "-c", "copy", "-fs",
        ]
        .map(OsString::from),
    );
    args.push(budget.to_string().into());
    if matches!(extension, "webm" | "mkv") {
        // Matroska writes a whole cluster at once, by default about five seconds of media, so
        // small clusters let the budget stop the copy close to it. Flushing every packet lets
        // ffmpeg see how much it has written; otherwise it runs a few clusters past the budget.
        let cluster = (budget / 32).max(64 * 1024);
        args.extend(["-cluster_size_limit".into(), cluster.to_string().into()]);
        args.extend(["-cluster_time_limit", "1000", "-flush_packets", "1"].map(OsString::from));
    }
    if matches!(extension, "mp4" | "m4a") {
        // The index goes first, so the copy starts playing before it has fully loaded.
        args.extend(["-movflags", "+faststart"].map(OsString::from));
    }
    args.push(output.clone().into());

    sandbox::run(
        "ffmpeg",
        &args,
        sandbox::Limits {
            timeout: step_timeout(deadline),
            // A hard stop well past the limit; a copy that lands just over it is tried again.
            output_bytes: job.max_bytes * 2,
        },
    )
    .await?;
    Ok(output)
}

/// Downloads a whole still image and re-encodes it as a JPEG under the target.
async fn shrink(
    job: &Job,
    input: &Path,
    directory: &Path,
    fetcher: &Fetcher,
    worker: &Path,
    deadline: Instant,
) -> Result<Prepared, Skip> {
    if job.size > MAX_SHRINK_INPUT {
        return Err(Skip::Untrimmable);
    }

    fetcher
        .to_file(&job.url, input, MAX_SHRINK_INPUT, None, deadline)
        .await
        .map_err(Skip::Fetch)?;

    let output = directory.join("output.jpg");
    let args: Vec<OsString> = vec![
        "--shrink".into(),
        input.into(),
        target(job.max_bytes).to_string().into(),
        output.clone().into(),
    ];

    sandbox::run(
        worker,
        &args,
        sandbox::Limits {
            timeout: step_timeout(deadline),
            output_bytes: job.max_bytes,
        },
    )
    .await
    .map_err(|error| Skip::TrimFailed(error.to_string()))?;

    Ok(Prepared {
        path: output,
        content_type: "image/jpeg",
        meta: vec![
            ("original-size", job.size.to_string()),
            ("compressed", "1".to_owned()),
        ],
    })
}

/// Runs the shrink worker: `--shrink <input> <target_bytes> <output>`. Writes a JPEG under the
/// target, stepping quality down and then halving the size, or exits with 1.
pub fn shrink_main(args: &[String]) -> ExitCode {
    let result = (|| {
        let [input, target, output] = args else {
            return Err("usage: --shrink <input> <target_bytes> <output>".to_owned());
        };
        let target: usize = target.parse().map_err(|_| "invalid target")?;
        let bytes = std::fs::read(input).map_err(|error| error.to_string())?;
        let picture = frames::decode_still(&bytes)?;
        drop(bytes);

        for (quality, scale) in SHRINK_STEPS {
            let resized = if scale < 1.0 {
                let width = ((picture.width() as f32 * scale) as u32).max(1);
                let height = ((picture.height() as f32 * scale) as u32).max(1);
                picture.resize(width, height, FilterType::Lanczos3)
            } else {
                picture.clone()
            };
            let jpeg = frames::encode_jpeg(&frames::flatten(&resized, frames::WHITE), quality)?;

            if jpeg.len() <= target {
                return std::fs::write(output, jpeg).map_err(|error| error.to_string());
            }
        }

        Err("the picture stays over the limit even at half size".to_owned())
    })();

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

/// The JPEG qualities and scales tried, in order, until a picture fits.
const SHRINK_STEPS: [(u8, f32); 4] = [(85, 1.0), (75, 1.0), (60, 1.0), (60, 0.5)];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        fetch::tests::{Reply, local, serve},
        frames::tests::{png, test_video, worker},
    };
    use image::DynamicImage;
    use std::io::Cursor;
    use std::sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    };

    /// Serves a file with range support, counting the bytes sent.
    async fn serve_file(bytes: Vec<u8>) -> (String, Arc<AtomicU64>) {
        let bytes = Arc::new(bytes);
        let sent = Arc::new(AtomicU64::new(0));
        let counter = sent.clone();
        let (address, _) = serve(move |head| {
            let range = head.lines().find_map(|line| {
                let value = line.to_lowercase();
                let value = value.strip_prefix("range: bytes=")?.to_owned();
                let (start, end) = value.split_once('-')?;
                Some((start.parse::<usize>().ok()?, end.trim().parse::<usize>().ok()?))
            });

            match range {
                Some((start, end)) => {
                    let end = end.min(bytes.len() - 1);
                    let body = bytes[start..=end].to_vec();
                    counter.fetch_add(body.len() as u64, Ordering::Relaxed);
                    Reply {
                        head: format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\n\r\n",
                            bytes.len(),
                            body.len()
                        ),
                        body: Arc::new(body),
                    }
                }
                None => {
                    counter.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                    Reply::ok(bytes.as_ref().clone())
                }
            }
        })
        .await;

        (format!("{address}/file"), sent)
    }

    fn job(url: &str, size: u64, max_bytes: u64) -> Job {
        Job {
            guild_id: "1".into(),
            attachment_id: "2".into(),
            url: url.into(),
            size,
            max_bytes,
        }
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    fn meta<'a>(prepared: &'a Prepared, name: &str) -> Option<&'a str> {
        prepared
            .meta
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_str())
    }

    fn duration(path: &Path) -> f64 {
        let output = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nw=1:nk=1",
            ])
            .arg(path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .unwrap()
    }

    /// Noise keeps the encoder from shrinking the test video below the bitrate.
    const VIDEO: [&str; 6] = [
        "-vf",
        "noise=alls=60:allf=t+u",
        "-c:v",
        "libx264",
        "-b:v",
        "3M",
    ];

    #[test]
    fn targets_leave_room() {
        assert_eq!(target(100), 95);
        assert_eq!(head_length(100), 105);
    }

    #[test]
    fn finds_moov_in_head() {
        let mut head = atom(b"ftyp", 24);
        head.extend(atom(b"moov", 100));
        head.extend(atom(b"mdat", 1_000));

        assert_eq!(locate_moov(&head), MoovLocation::InHead);
    }

    #[test]
    fn finds_moov_after_mdat() {
        let mut head = atom(b"ftyp", 24);
        head.extend_from_slice(&[0, 0, 0, 0, 0, 0x01, 0, 0]);
        head[24..28].copy_from_slice(&1_000_000u32.to_be_bytes());
        head[28..32].copy_from_slice(b"mdat");

        assert_eq!(locate_moov(&head), MoovLocation::After(24 + 1_000_000));
    }

    #[test]
    fn reads_64_bit_atom_sizes() {
        let mut head = atom(b"ftyp", 24);
        head.extend_from_slice(&1u32.to_be_bytes());
        head.extend_from_slice(b"mdat");
        head.extend_from_slice(&5_000_000_000u64.to_be_bytes());

        assert_eq!(locate_moov(&head), MoovLocation::After(24 + 5_000_000_000));
    }

    #[test]
    fn atoms_running_to_the_end_have_no_index() {
        let mut head = atom(b"ftyp", 24);
        head.extend_from_slice(&0u32.to_be_bytes());
        head.extend_from_slice(b"mdat");

        assert_eq!(locate_moov(&head), MoovLocation::Unknown);
        assert_eq!(locate_moov(b"\0\0\0\x02ftyp"), MoovLocation::Unknown);
    }

    fn atom(kind: &[u8; 4], size: u32) -> Vec<u8> {
        let mut bytes = size.to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        bytes.resize(size as usize, 0);
        bytes
    }

    #[tokio::test]
    async fn keeps_small_files_whole() {
        let picture = png(50, 50);
        let (url, _) = serve_file(picture.clone()).await;
        let directory = tempfile::tempdir().unwrap();

        let prepared = prepare_upload(
            &job(&url, picture.len() as u64, 1_000_000),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        assert_eq!(std::fs::read(&prepared.path).unwrap(), picture);
        assert_eq!(prepared.content_type, "image/png");
        assert!(prepared.meta.is_empty());
    }

    #[tokio::test]
    async fn unknown_types_are_stored_as_bytes() {
        let page = b"<!DOCTYPE html><script>alert(1)</script>".to_vec();
        let (url, _) = serve_file(page.clone()).await;
        let directory = tempfile::tempdir().unwrap();

        let prepared = prepare_upload(
            &job(&url, page.len() as u64, 1_000_000),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        assert_eq!(prepared.content_type, "application/octet-stream");
    }

    #[tokio::test]
    async fn trims_faststart_mp4() {
        let directory = tempfile::tempdir().unwrap();
        let mut args = VIDEO.to_vec();
        args.extend(["-movflags", "+faststart"]);
        let video = std::fs::read(test_video(directory.path(), "fast.mp4", 10, &args)).unwrap();
        let (url, sent) = serve_file(video.clone()).await;
        let max_bytes = video.len() as u64 / 3;

        let prepared = prepare_upload(
            &job(&url, video.len() as u64, max_bytes),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        let size = std::fs::metadata(&prepared.path).unwrap().len();
        assert!(size <= max_bytes && size > max_bytes / 2, "{size}");
        assert_eq!(prepared.content_type, "video/mp4");
        assert!(duration(&prepared.path) < 9.0);
        assert_eq!(
            meta(&prepared, "original-size"),
            Some(video.len().to_string().as_str())
        );
        assert!(meta(&prepared, "kept-seconds").is_some());
        assert!(sent.load(Ordering::Relaxed) <= head_length(max_bytes) + SNIFF_BYTES);
    }

    #[tokio::test]
    async fn trims_moov_at_end() {
        let directory = tempfile::tempdir().unwrap();
        let video = std::fs::read(test_video(directory.path(), "slow.mp4", 10, &VIDEO)).unwrap();
        assert!(matches!(
            locate_moov(&video[..1_000]),
            MoovLocation::After(_)
        ));
        let (url, sent) = serve_file(video.clone()).await;
        let max_bytes = video.len() as u64 / 3;

        let prepared = prepare_upload(
            &job(&url, video.len() as u64, max_bytes),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        let size = std::fs::metadata(&prepared.path).unwrap().len();
        assert!(size <= max_bytes && size > max_bytes / 2, "{size}");
        assert!(duration(&prepared.path) > 1.0);
        let full = duration(&directory.path().join("slow.mp4"));
        assert_eq!(
            meta(&prepared, "duration-seconds").map(|value| value.parse::<f64>().unwrap().round()),
            Some(full.round())
        );
        assert!(sent.load(Ordering::Relaxed) < video.len() as u64 / 2);
    }

    #[tokio::test]
    async fn trims_webm() {
        let directory = tempfile::tempdir().unwrap();
        let video = std::fs::read(test_video(
            directory.path(),
            "clip.webm",
            10,
            &[
                "-vf",
                "noise=alls=60:allf=t+u",
                "-c:v",
                "libvpx-vp9",
                "-b:v",
                "3M",
                "-deadline",
                "realtime",
                "-cpu-used",
                "8",
            ],
        ))
        .unwrap();
        let (url, _) = serve_file(video.clone()).await;
        let max_bytes = video.len() as u64 / 3;

        let prepared = prepare_upload(
            &job(&url, video.len() as u64, max_bytes),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        assert!(std::fs::metadata(&prepared.path).unwrap().len() <= max_bytes);
        assert_eq!(prepared.content_type, "video/webm");
        assert!(duration(&prepared.path) > 0.5);
    }

    #[tokio::test]
    async fn trims_gif() {
        let directory = tempfile::tempdir().unwrap();
        let gif = std::fs::read(test_video(
            directory.path(),
            "clip.gif",
            6,
            &["-vf", "noise=alls=60:allf=t+u"],
        ))
        .unwrap();
        let (url, _) = serve_file(gif.clone()).await;
        let max_bytes = gif.len() as u64 / 3;

        let prepared = prepare_upload(
            &job(&url, gif.len() as u64, max_bytes),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        assert!(std::fs::metadata(&prepared.path).unwrap().len() <= max_bytes);
        assert_eq!(prepared.content_type, "image/gif");
        assert!(image::load_from_memory(&std::fs::read(&prepared.path).unwrap()).is_ok());
    }

    #[tokio::test]
    async fn moov_too_big_skips() {
        let mut bytes = atom(b"ftyp", 24);
        bytes.extend(atom(b"mdat", 2_000_000));
        bytes.extend_from_slice(&u32::MAX.to_be_bytes());
        bytes.extend_from_slice(b"moov");
        bytes.resize(bytes.len() + 64, 0);
        bytes[8..12].copy_from_slice(b"isom");
        let (url, _) = serve_file(bytes.clone()).await;
        let directory = tempfile::tempdir().unwrap();

        let result = prepare_upload(
            &job(&url, bytes.len() as u64, 1_000_000),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await;

        assert!(matches!(result, Err(Skip::IndexNotFound)), "{result:?}");
    }

    #[tokio::test]
    async fn zip_skips_after_sniffing() {
        let mut zip = b"PK\x03\x04".to_vec();
        zip.resize(3_000_000, 1);
        let (url, sent) = serve_file(zip.clone()).await;
        let directory = tempfile::tempdir().unwrap();

        let result = prepare_upload(
            &job(&url, zip.len() as u64, 1_000_000),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await;

        assert!(matches!(result, Err(Skip::Untrimmable)), "{result:?}");
        assert_eq!(sent.load(Ordering::Relaxed), SNIFF_BYTES);
    }

    #[tokio::test]
    async fn shrinks_oversized_images() {
        // Noise doesn't compress, so the PNG is far larger than a JPEG of it.
        let noise = image::RgbImage::from_fn(1500, 1500, |x, y| {
            let value = (x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503)) as u8;
            image::Rgb([value, value.wrapping_mul(3), value.wrapping_mul(7)])
        });
        let mut picture = Vec::new();
        DynamicImage::ImageRgb8(noise)
            .write_to(&mut Cursor::new(&mut picture), image::ImageFormat::Png)
            .unwrap();
        let (url, _) = serve_file(picture.clone()).await;
        let directory = tempfile::tempdir().unwrap();
        let max_bytes = picture.len() as u64 / 2;

        let prepared = prepare_upload(
            &job(&url, picture.len() as u64, max_bytes),
            directory.path(),
            &Fetcher::with_check(local),
            &worker(),
            soon(),
        )
        .await
        .unwrap();

        assert!(std::fs::metadata(&prepared.path).unwrap().len() <= max_bytes);
        assert_eq!(prepared.content_type, "image/jpeg");
        assert_eq!(meta(&prepared, "compressed"), Some("1"));
    }
}
