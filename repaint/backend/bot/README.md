<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Bot</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The Discord bot itself (`@repaint/repaint`). Commands, buttons and modals, event handlers, and every moderation workflow live here: infractions, reports, ban requests, quick actions, logging, highlights, custom commands, detection and more.

It doesn't connect to Discord's gateway directly. The [gateway](../gateway/README.md) does that, and the bot reads its events from Redis. That's why restarting the bot is cheap.

## Running it

The bot needs PostgreSQL, Redis, a running [gateway](../gateway/README.md), the [automod engine](../../automod-engine/README.md) and the [message store](../../message-ingestion/README.md). It won't start until it can reach the last two.

```sh
cp repaint/backend/bot/.env.example repaint/backend/bot/.env   # then fill it in
bun run compile --filter=@repaint/repaint
node --enable-source-maps repaint/backend/bot/dist/index.js
```

In production it runs as one executable built by Bun's ahead-of-time compiler. `bun scripts/Aot.ts bot` writes it to `dist/bot-aot` after the compile above. The executable doesn't read `.env`, so its variables must be in the environment, as they are on Railway.

Run it from the repository root, because that's where it looks for `repaint.config.yml`.

Every variable is described in [`.env.example`](.env.example). The required ones are `BOT_TOKEN`, `DATABASE_URL` and `GATEWAY_REDIS_URL`. Some features switch on when you set their variables:

| Set this                                | And you get                                                    |
| --------------------------------------- | -------------------------------------------------------------- |
| `DASHBOARD_API_TOKEN`                   | The [dashboard](../../dashboard/README.md) can talk to the bot |
| `TRANSCRIPTS_ORIGIN`                    | Purges produce encrypted transcripts                           |
| `R2_*`                                  | Transcripts keep their attachments                             |
| `PLUGIN_REDIS_URL`, `PLUGIN_SECRET_KEY` | The [Plugin API](../../api/README.md) works                    |
| `SENTRY_DSN`, `AXIOM_*`                 | Error reporting and log shipping                               |

## Finding your way around `src/`

| Path                                                      | What's there                                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `index.ts`                                                | Startup. Importing it starts the bot, so don't import it.                         |
| `Runtime.ts`                                              | Shared clients: Discord, database, Redis, logger, registry                        |
| `Env.ts`                                                  | Environment parsing                                                               |
| `Lifecycle.ts`, `Jobs.ts`                                 | Shutdown handling and scheduled database jobs                                     |
| `DashboardApi.ts`, `Workers.ts`, `routes/`                | The dashboard's HTTP API, which worker answers each guild, and one file per route |
| `commands/`, `components/`, `events/`                     | One handler per file                                                              |
| `lib/handlers/`                                           | The handler framework: loading, argument parsing, dispatch                        |
| `lib/config/`                                             | Guild config snapshots (`GuildConfig`) and their compiled parts                   |
| `lib/*.ts`                                                | One file per feature                                                              |
| `lib/infractions/`, `lib/reports/`, `lib/detection/`, ... | Features too big for a single file                                                |

To follow a feature, start at its command or event handler, then open its file in `lib/`. Handlers get a `GuildConfig` snapshot, and they should use it for permission checks and for `config.render(...)` instead of reloading anything.

Two rules keep startup from tripping over import cycles:

- A base class lives apart from the manager that loads its subclasses.
- Anything `lib/config` imports must not import dashboard handlers.

## Checks

```sh
bun run --cwd repaint/backend/bot typecheck
bun run --cwd repaint/backend/bot lint
bun run --cwd repaint/backend/bot test
```

The detection tests need a real PostgreSQL server. They only read `TEST_DATABASE_URL` (never `DATABASE_URL`), and they create and drop their own databases on it. Point it at a throwaway server; without it they're skipped.

Handlers are loaded from `dist/`, and compiling doesn't clean it out. If you rename or delete a handler, delete its old compiled file too.

## Docker

Build from the repository root:

```sh
docker build -f repaint/backend/bot/Dockerfile -t repaint:local .
```

Mount `repaint.config.yml` at `/app/repaint.config.yml` and pass the environment in. The root `docker-compose.yaml` does both, and shares the socket volumes with the Rust services.
