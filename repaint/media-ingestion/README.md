<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Media service</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

An optional Rust service with two jobs: it saves attachments so transcripts can keep them, and it turns images and videos into frames for AI Auto Moderation. The crate and binary are called `repaint-media`.

Without it, everything still works. Transcripts just keep Discord's (expiring) links, and media goes unchecked.

## Keeping attachments for transcripts

Discord's attachment links expire after about a day, and deleted messages' attachments vanish soon after. To keep them, this service reads the [gateway](../backend/gateway/README.md) streams (with its own readers, so it never steals events from the bot). It uploads each attachment in servers with transcripts on to Cloudflare R2 as soon as it arrives.

1. **Buffered:** every attachment goes to `buffer/<guild>/<attachment>`.
2. **Saved:** when the bot saves a transcript, it copies the attachments that transcript shows to `media/<guild>/<attachment>` and records them in PostgreSQL. Saved media counts toward the server's quota.
3. **Expired:** an R2 lifecycle rule (set by the bot on startup) deletes `buffer/` after a day.

Files over a server's limit (50 MB on Swatch, 100 MB on Paintbrush) aren't dropped:

- **Video, audio and GIFs** keep their beginning. ffmpeg copies streams without re-encoding up to about 95% of the limit.
- **Still images** are re-encoded as smaller JPEGs until they fit.
- **Anything else** is skipped, and the transcript keeps Discord's link.

## Frames for AI Auto Moderation

The bot asks for a message's media over a local socket, using the same framing as the other services. The service downloads each file from Discord's hosts only, works out its real format from the bytes, and returns JPEG frames. A still image gives one frame, animations and videos a few spread across their length, and custom emojis get tiled into sheets. Anything it can't read is reported as _unchecked_, never as clean.

## Treating every file as hostile

Anyone can upload anything, so:

- **Nothing untrusted is decoded in the service process.** ffmpeg, ffprobe and this binary's own `--decode`/`--shrink` modes run as child processes, each with a 1 GiB memory cap, a CPU budget, an output cap and no core dumps.
- **Pictures are sized up before decoding:** at most 50 megapixels, 16,384 px per edge and 1,000 frames.
- **Downloads only go to Discord's hosts**, follow at most 3 redirects (each re-checked), and stop at their byte limit.
- **One server can't hog the queue.** Servers take turns, with per-server queue and trim limits, and disk space is reserved before a download starts.
- **The container** is read-only, runs as non-root with no capabilities, and has a process limit and a size-capped `/tmp`.

## Running it

```sh
cp repaint/media-ingestion/.env.example repaint/media-ingestion/.env   # then fill it in
cd repaint/media-ingestion
cargo run --release --locked
```

ffmpeg and ffprobe need to be on your `PATH` (the Docker image has them). Without the `R2_*` variables, the service skips the transcript side and only serves frames.

| Variable                                                                 | Default                                                                                                  |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `GATEWAY_REDIS_URL`                                                      | required                                                                                                 |
| `GATEWAY_NAMESPACE`                                                      | `repaint`                                                                                                |
| `SHARD_COUNT`                                                            | `1`                                                                                                      |
| `MEDIA_SOCKET`                                                           | `/run/repaint/media.sock`, or `\\.\pipe\repaint-media` on Windows                                        |
| `MEDIA_TCP`                                                              | Unset. Listen over TCP on this address instead of the socket, such as `[::]:7102`; needs `SERVICE_TOKEN` |
| `SERVICE_TOKEN`                                                          | Unset. The secret, 32 to 1024 bytes, every TCP connection must open with; it must match the bot's        |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | The R2 bucket; the bot and viewer need the same                                                          |
| `MEDIA_CONCURRENCY`                                                      | `4` uploads at once                                                                                      |
| `MEDIA_QUEUE_SIZE`                                                       | `1000` waiting; past that, attachments are skipped                                                       |
| `TRIM_CONCURRENCY`                                                       | `1` oversized file trimmed at once                                                                       |
| `MEDIA_DISK_BYTES`                                                       | `2147483648` (2 GiB) reserved for downloads                                                              |
| `FRAME_CONCURRENCY`                                                      | `4` media items read into frames at once                                                                 |

## Checks

The tests run ffmpeg and the `--decode` worker from `target/debug`, so build first. The sandbox limits need Linux.

```sh
cargo build
cargo test --locked
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```
