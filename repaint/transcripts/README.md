<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Transcript viewer</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

A small read-only web app (`@repaint/transcript-viewer`) for viewing purge transcripts. It's built with TanStack Start and React.

## How transcripts stay private

When the bot purges messages, it collects them along with one level of reply context and freezes everyone's current names and avatars. It compresses the snapshot and encrypts it with AES-256-GCM, using a fresh key and nonce for every transcript. PostgreSQL only ever gets the ciphertext.

The key goes in the link's fragment:

```text
https://transcripts.example.com/t/<id>#<key>
```

Browsers don't send the fragment to the server. The viewer serves the ciphertext, and the browser decrypts and renders it with Web Crypto. That means the server can't read transcripts, and no message content ever shows up in server-rendered HTML.

The flip side is that **the link is the permission**. The viewer doesn't check Discord roles, so anyone with the full link can read the transcript until it expires (7 to 14 days, set per server).

The server side is kept deliberately boring:

- It sends no-store, CSP, anti-framing, no-referrer and no-index headers.
- It limits database concurrency and keeps a process-wide request budget.
- Its database role can only read the transcript tables.
- It runs no analytics or third-party scripts.

Add proper rate limiting at your reverse proxy too, because the built-in budget isn't shared between replicas.

## Rendering

Messages, replies, mentions and spoilers come from Skyra's Discord components. On top of those, we render Discord markdown as React elements (never raw HTML), plus embeds and Components V2 (containers, sections, galleries, files and so on). Buttons and selects are inert, though link buttons still work.

Some limits and choices:

- 100 messages are mounted per page.
- Code blocks are highlighted with Lowlight's common grammars, up to 8,000 characters.
- Emoji use pinned Twemoji artwork.
- A transcript holds at most 500 messages plus 500 reply-context messages.

Reactions, edit history and polls aren't kept.

## Running it

1. Apply the migrations to your database (`bun run prisma:deploy`). The viewer needs the transcript tables.
2. Copy `.env.example` to `.env` here. Use a PostgreSQL role that can only `SELECT` from the transcript tables.
3. Set `TRANSCRIPTS_ORIGIN` in the bot's `.env` to wherever this runs (`http://localhost:3003` locally is fine).
4. From the repository root:

```sh
bun run compile --filter=@repaint/transcript-viewer
bun run --cwd repaint/transcripts dev
```

Set the `R2_*` variables too if you want saved attachments served (through short-lived signed links).

In production, only expose port 3003 through an HTTPS reverse proxy. The viewer needs no bot token and no OAuth secrets.

## Checks

```sh
bun run --cwd repaint/transcripts typecheck
bun run --cwd repaint/transcripts lint
bun run --cwd repaint/transcripts build
```
