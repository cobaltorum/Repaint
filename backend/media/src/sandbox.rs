//! Runs the programs that read untrusted media, ffmpeg, ffprobe, and this binary's own decode
//! worker, so a crafted file can't use more than its share.
//!
//! Each child gets a hard deadline and is killed with SIGKILL when it passes. On Linux it also
//! runs under resource limits: 1 GiB of address space, CPU time just over its deadline, and no
//! file larger than its output budget.

use std::{
    ffi::{OsStr, OsString},
    fmt,
    path::Path,
    process::Stdio,
    time::Duration,
};

/// How much of a failed child's standard error is kept for the log.
const STDERR_TAIL: usize = 2_000;

/// The decoders ffmpeg may use. Anything else in a file is refused rather than decoded.
pub const CODECS: &str = "h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,gif,png,mjpeg,webp,bmp,aac,mp3,mp3float,opus,vorbis,flac,pcm_s16le,pcm_s24le,pcm_f32le,pcm_u8";

/// What a child may use.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// How long it may run before it's killed.
    pub timeout: Duration,
    /// The largest file it may write. Only enforced on Linux.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub output_bytes: u64,
}

/// What a child printed, once it exited successfully.
#[derive(Debug)]
pub struct Output {
    pub stdout: Vec<u8>,
}

/// Why a child didn't finish.
#[derive(Debug)]
pub enum SandboxError {
    /// It ran past its deadline and was killed.
    Timeout,
    /// It exited unsuccessfully.
    Failed { status: String, stderr: String },
    /// It couldn't be started.
    Spawn(std::io::Error),
}

impl fmt::Display for SandboxError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout => write!(formatter, "it ran past its deadline and was killed"),
            Self::Failed { status, stderr } if stderr.is_empty() => {
                write!(formatter, "it exited with {status}")
            }
            Self::Failed { status, stderr } => {
                write!(formatter, "it exited with {status}: {stderr}")
            }
            Self::Spawn(error) => write!(formatter, "it couldn't be started: {error}"),
        }
    }
}

/// The only variables a child gets: where to find programs, and what Windows needs to start one.
/// The service's own environment holds its Redis and R2 credentials.
const KEPT_VARIABLES: [&str; 2] = ["PATH", "SystemRoot"];

/// Runs a program under the limits.
///
/// # Errors
///
/// Returns an error when the program can't start, runs past its deadline, or exits
/// unsuccessfully.
pub async fn run(
    program: impl AsRef<OsStr>,
    args: &[OsString],
    limits: Limits,
) -> Result<Output, SandboxError> {
    let mut command = tokio::process::Command::new(program);

    command
        .args(args)
        .env_clear()
        .envs(
            KEPT_VARIABLES
                .iter()
                .filter_map(|name| Some((name, std::env::var_os(name)?))),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Dropping the future at the deadline kills the child instead of leaving it running.
        .kill_on_drop(true);

    #[cfg(target_os = "linux")]
    {
        let cpu_seconds = limits.timeout.as_secs() + 2;
        let output_bytes = limits.output_bytes;

        // SAFETY: the closure only calls setrlimit, which is async-signal-safe.
        unsafe {
            command.pre_exec(move || {
                set_limit(libc::RLIMIT_AS, ADDRESS_SPACE_BYTES)?;
                set_limit(libc::RLIMIT_CPU, cpu_seconds)?;
                set_limit(libc::RLIMIT_FSIZE, output_bytes)?;
                set_limit(libc::RLIMIT_CORE, 0)
            });
        }
    }

    let child = command.spawn().map_err(SandboxError::Spawn)?;
    let output = tokio::time::timeout(limits.timeout, child.wait_with_output())
        .await
        .map_err(|_| SandboxError::Timeout)?
        .map_err(SandboxError::Spawn)?;

    if output.status.success() {
        return Ok(Output {
            stdout: output.stdout,
        });
    }

    let tail = &output.stderr[output.stderr.len().saturating_sub(STDERR_TAIL)..];

    Err(SandboxError::Failed {
        status: output.status.to_string(),
        stderr: String::from_utf8_lossy(tail).trim().to_owned(),
    })
}

/// The most address space a child may map.
#[cfg(target_os = "linux")]
const ADDRESS_SPACE_BYTES: u64 = 1024 * 1024 * 1024;

/// Sets one resource limit, hard and soft, in a child about to run.
#[cfg(target_os = "linux")]
fn set_limit(resource: libc::__rlimit_resource_t, value: u64) -> std::io::Result<()> {
    let limit = libc::rlimit {
        rlim_cur: value as libc::rlim_t,
        rlim_max: value as libc::rlim_t,
    };

    // SAFETY: setrlimit reads the struct and changes only this process's limits.
    if unsafe { libc::setrlimit(resource, &limit) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// The arguments that open an untrusted file in ffmpeg or ffprobe.
///
/// The container is stated rather than guessed, and only local files may be opened, so a file
/// posing as a playlist can't make ffmpeg read other files or reach the network.
pub fn ffmpeg_input(demuxer: &str, path: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-probesize",
        "32M",
        "-analyzeduration",
        "10M",
        "-threads",
        "1",
        "-codec_whitelist",
        CODECS,
        "-f",
        demuxer,
        "-i",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();

    args.push(path.as_os_str().to_owned());
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::time::Instant;

    #[cfg(unix)]
    fn limits(timeout: Duration) -> Limits {
        Limits {
            timeout,
            output_bytes: 1024 * 1024,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kills_at_deadline() {
        let started = Instant::now();
        let result = run("sleep", &["5".into()], limits(Duration::from_millis(200))).await;

        assert!(matches!(result, Err(SandboxError::Timeout)), "{result:?}");
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reports_failure_stderr() {
        let result = run(
            "sh",
            &["-c".into(), "echo boom >&2; exit 3".into()],
            limits(Duration::from_secs(5)),
        )
        .await;

        match result {
            Err(SandboxError::Failed { stderr, .. }) => assert!(stderr.contains("boom")),
            other => panic!(
                "expected a failure, got {:?}",
                other.map(|output| output.stdout)
            ),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn returns_stdout() {
        let output = run("echo", &["hello".into()], limits(Duration::from_secs(5)))
            .await
            .unwrap();

        assert_eq!(output.stdout, b"hello\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn children_dont_see_the_environment() {
        // Cargo sets this for every test, and it stands in for the service's credentials.
        assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());

        let output = run("env", &[], limits(Duration::from_secs(5)))
            .await
            .unwrap();
        let variables = String::from_utf8(output.stdout).unwrap();

        assert!(
            variables.lines().all(|line| line.starts_with("PATH=")),
            "{variables}"
        );
    }

    #[test]
    fn input_states_the_demuxer_and_only_allows_files() {
        let args = ffmpeg_input("mov", Path::new("/tmp/input"));
        let joined = args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");

        assert!(joined.contains("-protocol_whitelist file"));
        assert!(joined.contains("-f mov"));
        assert!(joined.contains(&format!("-codec_whitelist {CODECS}")));
        assert!(joined.ends_with("-i /tmp/input"));
    }
}
