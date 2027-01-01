<div align="center">
	<a href="../../README.md"><img src="../../frontend/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/transcripts</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

What a transcript looks like, and how it's sealed. The bot uses it to build transcripts, and the [viewer](../../frontend/website/README.md#transcripts) uses it to open them.

- **`@repaint/transcripts`** is browser-safe: the snapshot types, size bounds and URL validation.
- **`@repaint/transcripts/crypto`** is Node-only: it compresses a snapshot and encrypts it with AES-256-GCM under a fresh key, using the transcript ID as additional data.

Embeds and components use discord-core's serialised types, so there's only ever one shape for them.

## Checks

```sh
bun run --cwd packages/transcripts typecheck
bun run --cwd packages/transcripts lint
```
