<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Dashboard</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Repaint's web dashboard (`@repaint/dashboard`), the one at dashboard.paint.blue. Server owners sign in with Discord and change everything from here: moderation, automod, logging, commands, highlights, and every message Repaint sends.

It's a [TanStack Start](https://tanstack.com/start) app with React, Tailwind and shadcn/ui.

## How it talks to the bot

The dashboard never reads or writes guild settings in the database itself. Every load and save is a typed call to the bot over Redis, through [`packages/rpc`](../../packages/rpc/README.md), using the contracts in [`packages/dashboard-contracts`](../../packages/dashboard-contracts/README.md). Each call goes to the bot worker that owns the guild's shard, and the bot checks that the signed-in user is actually allowed before it answers.

So if a page loads nothing, check that the bot is running with the same `DASHBOARD_REDIS_URL` and the same Discord application. The dashboard has no database connection at all.

## Running it

```sh
cp repaint/dashboard/.env.example repaint/dashboard/.env   # then fill it in
bun run compile --filter=@repaint/dashboard^...           # build its dependencies
bun run --cwd repaint/dashboard dev
```

It runs on `http://127.0.0.1:3002`. Register `<DASHBOARD_ORIGIN>/callback` as a redirect URL on your Discord application.

| Variable                                     | What it's for                                                      |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Discord OAuth                                                      |
| `DASHBOARD_ORIGIN`                           | The public URL, such as `https://dashboard.paint.blue`             |
| `DASHBOARD_REDIS_URL`                        | The Redis shared with the bot, for calls, sessions and rate limits |
| `DASHBOARD_SESSION_SECRET`                   | Signs the anonymous OAuth rate-limit cookies; at least 32 bytes    |
| `API_ORIGIN`                                 | Optional, the Plugin API's address shown on the Plugins page       |
| `DASHBOARD_ENABLE_HSTS`                      | Turn on once it's behind HTTPS for good                            |
| `LOG_LEVEL`                                  | `info` by default                                                  |

Give the dashboard its own Redis ACL user, and keep Redis off the internet.

## Finding your way around `src/`

| Path          | What's there                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| `routes/`     | TanStack file routes; `_app/` is everything behind sign-in                                                |
| `pages/`      | One component per settings page, with subfolders for big ones                                             |
| `components/` | Shared UI: `ui/` is shadcn, `settings/` holds the form controls, `message-editor/` is the response editor |
| `server/`     | Server functions: auth, sessions, and calls to the bot                                                    |
| `lib/`        | Client-side helpers and page metadata                                                                     |

## Checks

```sh
bun run --cwd repaint/dashboard typecheck
bun run --cwd repaint/dashboard lint
bun run --cwd repaint/dashboard test
```
