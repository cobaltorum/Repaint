# Developing Repaint

How to run Repaint on your own machine and work on it. For how the services fit together, read [ARCHITECTURE.md](ARCHITECTURE.md). Before opening a pull request, read [CONTRIBUTING.md](CONTRIBUTING.md).

## Layout

```text
backend/
├── core/         Commands, moderation, automod, and the dashboard's and plugins' APIs
├── media/        Saves attachments to R2 and reads media into frames for AI automod
└── relay/        The Discord connection, and everything about stored messages

crates/           Rust code that more than one program uses
├── automod/      Matches messages against automod rules
├── config/       Server, user and instance settings: their rules, defaults and templates
├── database/     The main database's tables, connections and migrations
├── responses/    The editable messages and their compiler
├── rules-wasm/   The settings' rules as WebAssembly, for packages/rules
├── service/      What every service shares: sockets, logging, Redis and R2
└── text/         Pattern matching, durations and numbers

frontend/
├── dashboard/    The web dashboard (dashboard.paint.blue)
├── devpanel/     The developer panel, for the people who run Repaint
└── website/      The public site, docs and transcript viewer (paint.blue)

packages/         TypeScript that the frontends share
├── dashboard-contracts/  The dashboard API's routes, and what they take and return
├── database/     The Prisma schema and migrations, and generated Kysely types
├── rules/        The settings' rules, run as WebAssembly
├── storage/      The Cloudflare R2 client for transcript media
└── transcripts/  Transcripts' format and encryption
```

The frontends and packages have READMEs of their own.

## Running it locally

You'll need:

- Rust, through [rustup](https://rustup.rs), which picks the version in [rust-toolchain.toml](rust-toolchain.toml) by itself. For the dashboard and dev panel, also run `rustup target add wasm32-unknown-unknown`.
- [Bun](https://bun.sh), 1.5 or newer, and Node.js for the frontends
- PostgreSQL and Redis
- ffmpeg and ffprobe on your `PATH`, only for the media service

Install and set up your config files:

```sh
bun install
cp backend/core/.env.example backend/core/.env
cp backend/relay/.env.example backend/relay/.env
cp backend/media/.env.example backend/media/.env
cp repaint.config.example.yml backend/core/repaint.config.yml
```

At minimum the core wants `BOT_TOKEN`, `DATABASE_URL` and `GATEWAY_REDIS_URL`, and the relay wants the same token and Redis. Everything else in the `.env.example` files is optional and explained there. Use a **development** database: the core applies missing migrations to it when it starts.

```sh
bun dev                   # the relay, media service, core and dashboard
bun dev relay core        # only these
bun dev all               # the website and dev panel too
```

## Running it with Docker

[`docker-compose.yaml`](docker-compose.yaml) runs the whole stack. PostgreSQL and Redis aren't included, so bring your own and point the URLs at them.

```sh
cp .env.example .env   # one file for every service, grouped by service
docker compose up -d --build
```

The optional apps sit behind Compose profiles. List the ones you want in `COMPOSE_PROFILES`: `dashboard`, `website`, `devpanel`, `media`. Locally, `docker-compose.override.yaml` is picked up automatically and publishes the web apps on `127.0.0.1`.

The compose file also has notes for deploying on [Dokploy](https://dokploy.com). The core also answers the Plugin API on port 3004. Point a subdomain there to offer it.

## Day-to-day commands

All from the repository root:

| Command                   | What it does                                         |
| ------------------------- | ---------------------------------------------------- |
| `cargo build`             | Builds the services                                  |
| `cargo test`              | Runs the Rust tests (see below)                      |
| `bun run compile`         | Builds the frontends and their packages              |
| `bun run typecheck`       | Typechecks the frontends                             |
| `bun run lint`            | Runs oxlint on the TypeScript                        |
| `bun run test`            | Runs the frontends' tests with Vitest                |
| `bun run format`          | Formats the TypeScript with Prettier (writes files!) |
| `bun run prisma:generate` | Regenerates database types from the Prisma schema    |
| `bun run prisma:deploy`   | Applies new migrations to the database in `.env`     |

To narrow anything to one workspace, use Turbo's filter, e.g. `bun run compile --filter=@repaint/dashboard`.

The relay's, core's and database's tests start PostgreSQL and Redis in two Docker containers, which each run replaces and which remove themselves after ten minutes. Run one `cargo test` at a time. The media service's tests need ffmpeg and Linux, so elsewhere run them in Docker too:

```sh
cargo test --workspace --exclude repaint-media
docker build -f backend/media/Dockerfile --target test .
```

Some files are generated. Their tests fail when they're out of date, and write them again like this:

| Command                                                   | What it writes                                 |
| --------------------------------------------------------- | ---------------------------------------------- |
| `UPDATE_RULES=1 cargo test -p repaint-rules`              | `packages/rules/src/Generated.ts`              |
| `UPDATE_TABLES=1 cargo test -p repaint-database tables`   | `crates/database/src/tables.rs` (needs Docker) |
| `UPDATE_REFERENCE=1 cargo test -p repaint-core reference` | The lists in the website's docs                |

## Updating from the TypeScript version

The bot used to be five services, and is now three. The database, settings and stored messages carry over as they are.

| Before                                  | Now             |
| --------------------------------------- | --------------- |
| `repaint` (the bot), `repaint-api`      | `repaint-core`  |
| `repaint-gateway`, `repaint-messages`   | `repaint-relay` |
| `repaint-media`, and the three web apps | The same names  |

1. Back up PostgreSQL.
2. Stop every old service. The old gateway and the relay must never run at once.
3. Use the new `docker-compose.yaml`. The relay takes over the `repaint_messages` volume. Without Compose, give it the folder the message store used, as `MESSAGES_DIRECTORY`.
4. Point the Plugin API's domain at the core's port 3004. The `api` profile and `PLUGIN_REDIS_URL` are gone.
5. Set the dashboard's `BOT_API_URL` to the core, such as `http://repaint-core:3008`. Compose does this already.
6. Start everything again. The relay comes first, and the core waits for it.

To go back, stop the three services and start the old ones with the old Compose file.
