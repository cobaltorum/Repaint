<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/storage</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

A small Cloudflare R2 client for transcript media, shared by the bot (which saves media) and the [transcript viewer](../../repaint/website/README.md#transcripts) (which serves it). It's built on the AWS S3 SDK.

- `R2Storage` uploads, copies, deletes and signs short-lived download links.
- `bufferKey` and `mediaKey` name where an attachment lives: `buffer/<guild>/<attachment>` while it waits, and `media/<guild>/<attachment>` once a transcript keeps it.
- `r2FromEnv(env)` builds a client from the `R2_*` variables, or returns `null` when they aren't set, so media is simply off.

The Rust [media service](../../repaint/media-ingestion/README.md) writes the same keys with its own client.

## Checks

```sh
bun run --cwd packages/storage typecheck
bun run --cwd packages/storage lint
```
