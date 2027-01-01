//! Finding a file's real format from its first bytes, and the choices that depend on it: which
//! demuxer opens it, whether it can be read into frames or trimmed, and what type it's stored as.
//!
//! The extension and the type an uploader claims are never trusted.

/// A format this service recognises.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Png,
    Jpeg,
    Gif,
    Webp,
    Avif,
    Bmp,
    Mp4,
    Mov,
    Webm,
    Avi,
    Mp3,
    M4a,
    Ogg,
    Flac,
    Wav,
}

/// HEIF brands. Neither the decode worker nor ffmpeg reads these reliably, so they're refused.
const HEIF_BRANDS: [&[u8; 4]; 8] = [
    b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1",
];

/// Atoms a QuickTime file without an `ftyp` box may start with.
const QUICKTIME_ATOMS: [&[u8; 4]; 6] = [b"moov", b"mdat", b"wide", b"free", b"skip", b"pnot"];

/// Finds a file's format from its first bytes.
pub fn detect(bytes: &[u8]) -> Option<Format> {
    let at = |start: usize, end: usize| bytes.get(start..end).unwrap_or_default();

    if bytes.first() == Some(&0x89) && at(1, 4) == b"PNG" {
        return Some(Format::Png);
    }
    if at(0, 3) == b"\xff\xd8\xff" {
        return Some(Format::Jpeg);
    }
    if at(0, 4) == b"GIF8" {
        return Some(Format::Gif);
    }
    if at(0, 4) == b"RIFF" {
        return match at(8, 12) {
            b"WEBP" => Some(Format::Webp),
            b"AVI " => Some(Format::Avi),
            b"WAVE" => Some(Format::Wav),
            _ => None,
        };
    }
    if at(0, 4) == b"\x1a\x45\xdf\xa3" {
        return Some(Format::Webm);
    }

    // A bitmap starts with "BM", the file size, then four reserved bytes that are always zero.
    if at(0, 2) == b"BM" && bytes.len() > 14 && at(6, 10) == [0, 0, 0, 0] {
        return Some(Format::Bmp);
    }
    if at(4, 8) == b"ftyp" {
        let brand = at(8, 12);

        return match brand {
            b"avif" | b"avis" => Some(Format::Avif),
            b"qt  " => Some(Format::Mov),
            b"M4A " => Some(Format::M4a),
            _ if HEIF_BRANDS.iter().any(|heif| brand == *heif) => None,
            _ => Some(Format::Mp4),
        };
    }
    if QUICKTIME_ATOMS.iter().any(|atom| at(4, 8) == *atom) {
        return Some(Format::Mov);
    }
    if at(0, 4) == b"OggS" {
        return Some(Format::Ogg);
    }
    if at(0, 4) == b"fLaC" {
        return Some(Format::Flac);
    }

    // An MP3 starts with an ID3 tag or straight with a frame, whose first 11 bits are set.
    if at(0, 3) == b"ID3"
        || (at(0, 1) == [0xff] && at(1, 2).first().is_some_and(|byte| byte & 0xe0 == 0xe0))
    {
        return Some(Format::Mp3);
    }

    None
}

impl Format {
    /// The ffmpeg demuxer that opens this format.
    pub fn demuxer(self) -> &'static str {
        match self {
            Self::Mp4 | Self::Mov | Self::Avif | Self::M4a => "mov",
            Self::Webm => "matroska",
            Self::Avi => "avi",
            Self::Bmp => "bmp_pipe",
            Self::Gif => "gif",
            Self::Png => "png_pipe",
            Self::Jpeg => "jpeg_pipe",
            Self::Webp => "webp_pipe",
            Self::Mp3 => "mp3",
            Self::Ogg => "ogg",
            Self::Flac => "flac",
            Self::Wav => "wav",
        }
    }

    /// Whether frames are read from this format for AI Auto Moderation.
    pub fn is_frame_format(self) -> bool {
        !matches!(
            self,
            Self::Mp3 | Self::M4a | Self::Ogg | Self::Flac | Self::Wav
        )
    }

    /// Whether an oversized file of this format can be cut short and still play.
    pub fn is_trimmable(self) -> bool {
        matches!(
            self,
            Self::Mp4
                | Self::Mov
                | Self::Webm
                | Self::Gif
                | Self::Mp3
                | Self::M4a
                | Self::Ogg
                | Self::Flac
                | Self::Wav
        )
    }

    /// Whether this is a still image the decode worker reads.
    pub fn is_still_image(self) -> bool {
        matches!(
            self,
            Self::Png | Self::Jpeg | Self::Webp | Self::Avif | Self::Bmp
        )
    }

    /// Whether frames of this format are read by ffmpeg rather than the decode worker.
    pub fn requires_ffmpeg(self) -> bool {
        // GIFs can hold thousands of frames, so ffmpeg seeks to the few that are needed instead
        // of the worker decoding them all; AVIF needs a decoder the worker doesn't carry.
        matches!(
            self,
            Self::Mp4 | Self::Mov | Self::Webm | Self::Avi | Self::Bmp | Self::Gif | Self::Avif
        )
    }

    /// The type the file is stored with.
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
            Self::Avif => "image/avif",
            Self::Bmp => "image/bmp",
            Self::Mp4 => "video/mp4",
            Self::Mov => "video/quicktime",
            Self::Webm => "video/webm",
            Self::Avi => "video/x-msvideo",
            Self::Mp3 => "audio/mpeg",
            Self::M4a => "audio/mp4",
            Self::Ogg => "audio/ogg",
            Self::Flac => "audio/flac",
            Self::Wav => "audio/wav",
        }
    }

    /// The file extension ffmpeg writes a trimmed copy with, which picks its muxer.
    pub fn extension(self) -> &'static str {
        match self {
            Self::Mp4 | Self::Mov => "mp4",
            Self::M4a => "m4a",
            Self::Webm => "webm",
            Self::Gif => "gif",
            Self::Mp3 => "mp3",
            Self::Ogg => "ogg",
            Self::Flac => "flac",
            Self::Wav => "wav",
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
            Self::Avif => "avif",
            Self::Bmp => "bmp",
            Self::Avi => "avi",
        }
    }
}

/// Picks up to `maximum` frame indexes spread evenly across `count` frames, first and last
/// included.
pub fn pick_frame_indexes(count: usize, maximum: usize) -> Vec<usize> {
    if count == 0 || maximum == 0 {
        return Vec::new();
    }
    if count == 1 || maximum == 1 {
        return vec![0];
    }

    let mut indexes: Vec<usize> = (0..maximum)
        .map(|position| ((position * (count - 1)) as f64 / (maximum - 1) as f64).round() as usize)
        .collect();

    indexes.dedup();

    indexes
}

/// Picks up to `maximum` moments spread across a video, in seconds.
pub fn pick_timestamps(duration: f64, maximum: usize) -> Vec<f64> {
    if !duration.is_finite() || duration <= 0.0 || maximum <= 1 {
        return vec![0.0];
    }

    // Seeking to the exact end often returns no frame, so the last sample stays inside.
    let end = duration * 0.9;
    let mut timestamps: Vec<f64> = (0..maximum)
        .map(|index| index as f64 * end / (maximum - 1) as f64)
        .collect();

    timestamps.dedup();

    timestamps
}

/// The width of the picture a print is read from; one more than its height, so each row has eight
/// neighbouring pairs.
pub const PRINT_WIDTH: usize = 9;

/// The height of the picture a print is read from.
pub const PRINT_HEIGHT: usize = 8;

/// Turns a 9×8 greyscale picture into a 64-bit difference hash, as 16 hex digits, or None when
/// it's too plain to tell apart from other plain pictures.
pub fn dhash(pixels: &[u8; PRINT_WIDTH * PRINT_HEIGHT]) -> Option<String> {
    let mut bits = 0u64;
    let mut differences = 0;

    for y in 0..PRINT_HEIGHT {
        for x in 0..PRINT_WIDTH - 1 {
            let change =
                i16::from(pixels[y * PRINT_WIDTH + x + 1]) - i16::from(pixels[y * PRINT_WIDTH + x]);

            bits = (bits << 1) | u64::from(change > PRINT_STEP);
            if change.abs() > PRINT_STEP {
                differences += 1;
            }
        }
    }

    (differences >= FEWEST_DIFFERENCES).then(|| format!("{bits:016x}"))
}

/// How much brighter a pixel must be than its left neighbour to set its bit.
const PRINT_STEP: i16 = 2;

/// Fewer changing pairs than this means the picture is too plain to compare.
const FEWEST_DIFFERENCES: u32 = 16;

#[cfg(test)]
mod tests {
    use super::*;

    fn padded(start: &[u8]) -> Vec<u8> {
        let mut bytes = start.to_vec();
        bytes.resize(64, 0);
        bytes
    }

    #[test]
    fn detects_formats_from_magic_bytes() {
        let cases: [(&[u8], Format); 15] = [
            (b"\x89PNG\r\n\x1a\n", Format::Png),
            (b"\xff\xd8\xff\xe0", Format::Jpeg),
            (b"GIF89a", Format::Gif),
            (b"RIFF\0\0\0\0WEBPVP8 ", Format::Webp),
            (b"RIFF\0\0\0\0AVI LIST", Format::Avi),
            (b"RIFF\0\0\0\0WAVEfmt ", Format::Wav),
            (b"\x1a\x45\xdf\xa3", Format::Webm),
            (b"BM\x10\0\0\0\0\0\0\0", Format::Bmp),
            (b"\0\0\0\x18ftypavif", Format::Avif),
            (b"\0\0\0\x18ftypisom", Format::Mp4),
            (b"\0\0\0\x18ftypqt  ", Format::Mov),
            (b"\0\0\0\x18ftypM4A ", Format::M4a),
            (b"\0\0\0\x08moov", Format::Mov),
            (b"OggS\0\x02", Format::Ogg),
            (b"fLaC\0\0\0\x22", Format::Flac),
        ];

        for (start, format) in cases {
            assert_eq!(detect(&padded(start)), Some(format), "{start:?}");
        }

        assert_eq!(detect(&padded(b"ID3\x04")), Some(Format::Mp3));
        assert_eq!(detect(&padded(b"\xff\xfb\x90\x00")), Some(Format::Mp3));
    }

    #[test]
    fn refuses_heif_and_unknown_files() {
        assert_eq!(detect(&padded(b"\0\0\0\x18ftypheic")), None);
        assert_eq!(detect(&padded(b"PK\x03\x04")), None);
        assert_eq!(detect(&padded(b"%PDF-1.7")), None);
        assert_eq!(detect(&padded(b"<!DOCTYPE html>")), None);
        assert_eq!(detect(b""), None);
        assert_eq!(detect(b"BM"), None);
    }

    #[test]
    fn frames_only_from_the_original_formats() {
        assert!(Format::Gif.is_frame_format());
        assert!(Format::Avi.is_frame_format());
        assert!(!Format::Mp3.is_frame_format());
        assert!(!Format::Wav.is_frame_format());
    }

    #[test]
    fn trims_only_timed_media() {
        assert!(Format::Mp4.is_trimmable());
        assert!(Format::Gif.is_trimmable());
        assert!(Format::Flac.is_trimmable());
        assert!(!Format::Png.is_trimmable());
        assert!(!Format::Avi.is_trimmable());
    }

    #[test]
    fn content_types_come_from_an_allowlist() {
        assert_eq!(Format::Mov.content_type(), "video/quicktime");
        assert_eq!(Format::Webm.content_type(), "video/webm");
        assert_eq!(Format::Png.content_type(), "image/png");
        assert_eq!(Format::Mp3.content_type(), "audio/mpeg");
    }

    #[test]
    fn picks_frames_evenly() {
        assert_eq!(pick_frame_indexes(10, 4), [0, 3, 6, 9]);
        assert_eq!(pick_frame_indexes(1, 4), [0]);
        assert_eq!(pick_frame_indexes(3, 8), [0, 1, 2]);
        assert_eq!(pick_frame_indexes(0, 4), Vec::<usize>::new());
    }

    #[test]
    fn picks_timestamps_inside_the_video() {
        assert_eq!(pick_timestamps(10.0, 4), [0.0, 3.0, 6.0, 9.0]);
        assert_eq!(pick_timestamps(f64::NAN, 4), [0.0]);
        assert_eq!(pick_timestamps(0.0, 4), [0.0]);
        assert_eq!(pick_timestamps(10.0, 1), [0.0]);
    }

    #[test]
    fn hashes_only_detailed_pictures() {
        assert_eq!(dhash(&[128; 72]), None);

        let mut gradient = [0u8; 72];
        for (index, pixel) in gradient.iter_mut().enumerate() {
            *pixel = ((index % 9) * 25) as u8;
        }

        assert_eq!(dhash(&gradient).as_deref(), Some("ffffffffffffffff"));
    }
}
