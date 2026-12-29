<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Website</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Repaint's public site at `paint.blue` (`@repaint/website`): the home page, the docs, the privacy policy, the terms of service, and the viewer for transcripts. It's a TanStack Start app, server rendered so every page ships its own title, description and embed tags. Paste any link in Discord and it unfurls properly.

It never talks to the bot or to Redis. It uses PostgreSQL for two things, each with a login of its own: transcripts and the form for erasure requests. Without those logins, everything else still works.

## Running it

```sh
bun run --cwd repaint/website dev
```

It runs on `http://127.0.0.1:3005`.

| Variable            | What it's for                                                            |
| ------------------- | ------------------------------------------------------------------------ |
| `DISCORD_CLIENT_ID` | The bot's application ID. Without it, the bar's "Invite" link hides      |
| `WEBSITE_ORIGIN`    | The site's own URL, for canonical and embed links (`https://paint.blue`) |
| `DASHBOARD_ORIGIN`  | Where "Open Dashboard" goes (`https://dashboard.paint.blue`)             |
| `API_ORIGIN`        | The Plugin API's address in the code sample (`https://api.paint.blue`)   |

| `TRANSCRIPTS_DATABASE_URL` | A PostgreSQL role that can only `SELECT` from the transcript tables |
| `TRANSCRIPTS_ADDRESS_HEADER` | Header with the visitor's address, for the limit on requests. Without it, the last entry of `X-Forwarded-For` |
| `TRANSCRIPTS_OLD_ORIGIN` | The address transcripts used to have. Point its domain here too, and its links still open |
| `R2_*` | The bucket with transcripts' saved attachments. Without it, they aren't shown |

The erasure form's variables are in `.env.example`.

"Invite" links to Discord's install page with only the client ID, so it uses the install settings (scopes and permissions) from the Developer Portal.

## Looks

It shares the dashboard's look on purpose. `src/styles/globals.css` starts with a copy of the dashboard's colour tokens. If the palette changes there, change it here too.

The motion is plain CSS, with no animation library. On the home page, paint is rolled on behind the hero and the closing panel, and each feature's picture plays its messages once when you reach it. Those are `.scene`s in `globals.css`. Everything else fades up softly with `.fade`, a whole block at a time. Give anything new on the page one too. Nothing moves with reduced motion on.

Show email addresses with `<Mail />`: `contact@paint.blue` by default, and `to={PRIVACY_EMAIL}` for privacy and data requests. Cloudflare rewrites plain email addresses in the page, which makes React draw the whole page again.

## Docs

The docs at `/docs` are MDX files in `src/docs/pages`. To add a page:

1. Add it to `src/docs/Navigation.ts`, which holds its title, its description and its place in the sidebar.
2. Write `src/docs/pages/<slug>.mdx`. The components it can use, such as `<Chat>`, `<Options>` and `<Limits>`, are listed in `src/components/docs/Prose.tsx`.

A link to a docs page or heading that doesn't exist fails the build.

Commands, plan limits, variables, signals and default messages aren't written by hand. A bot test reads them from the bot's code and writes `src/docs/reference/*.json`. It fails when they're out of date. To refresh them, compile the bot and run this from `repaint/backend/bot`:

```sh
bunx vitest run tests/docs -u
```

The pages are written by hand, so a change to a feature or to a setting's name has to reach its page too.

## Transcripts

The page at `/t/<id>` shows a transcript, such as of a purge. The bot compresses the messages and encrypts them with AES-256-GCM, using a fresh key and nonce for every transcript. PostgreSQL only ever gets the ciphertext.

The key goes in the link's fragment:

```text
https://paint.blue/t/<id>#<key>
```

Browsers don't send the fragment to the server. The site serves the ciphertext, and the browser decrypts and renders it with Web Crypto. That means the server can't read transcripts, and no message content ever shows up in server-rendered HTML.

The flip side is that **the link is the permission**. The page doesn't check Discord roles, so anyone with the full link can read the transcript until it expires.

Keep these in mind when changing the site:

- **Transcript pages have stricter headers** (`src/start.ts`): no-store, no-referrer and no-index. Don't add analytics or third-party scripts to the site, since a script here could read transcripts.
- **They load only `src/styles/transcript.css`**, not `globals.css`, whose reset would change how messages look. Link to other pages from them with a plain `<a>`, so the right stylesheet loads.
- **Server code goes in `src/server`**, called from the server functions in `src/lib`. Otherwise the database client ends up in the browser and the page breaks.
- **Requests are limited** per address and overall, in memory, so the limit isn't shared between replicas. Add proper rate limiting at your reverse proxy too.

Messages, replies, mentions and spoilers come from Skyra's Discord components. On top of those, we render Discord markdown as React elements (never raw HTML), plus embeds and Components V2. Buttons and selects do nothing, though link buttons still work. It mounts 100 messages per page and highlights code blocks up to 8,000 characters. Reactions, edit history and polls aren't kept.

To see transcripts locally, set `TRANSCRIPTS_DATABASE_URL` here and `TRANSCRIPTS_ORIGIN=http://localhost:3005` in the bot's `.env`.

## Legal pages

`src/routes/privacy.tsx` and `src/routes/terms.tsx` hold the policy and the terms as plain JSX. Each starts with an `UPDATED` date. Change it with any edit that changes what they say.

The privacy policy describes what the code actually stores and for how long. When a feature starts storing something new, or a retention period, provider or plan limit changes, the policy has to change with it.

## Checks

```sh
bun run --cwd repaint/website typecheck
bun run --cwd repaint/website lint
bun run --cwd repaint/website test
```
