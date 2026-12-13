# Repaint

Repaint is an open-source Discord moderation bot that tries hard not to get in your way. Nearly everything it says can be rewritten from the dashboard, automod runs in a dedicated Rust engine, and purged messages turn into encrypted transcripts that only people with the link can read.

This repository holds all of it: the bot, the services around it, the dashboard, and the shared packages they're built from.

## What's in here

Everything that runs lives under `repaint/`. Shared code lives under `repaint/pkg/`.

```text
repaint/
├── backend/
│   ├── bot/              The Discord bot: commands, events, moderation workflows
│   └── gateway/          Holds the Discord gateway connection and streams events to the bot
├── automod-engine/       Rust service that inspects messages against automod rules
├── message-ingestion/    Rust service that stores the messages the bot sees
├── media-ingestion/      Rust service that buffers attachments and reads media for AI automod
├── dashboard/            The web dashboard (dashboard.repaint.mt)
├── transcripts/          The encrypted transcript viewer
├── website/              The public site, privacy policy and terms (repaint.mt)
├── api/                  The public Plugin API that third-party apps call
└── pkg/
    ├── config/           Guild, user, and instance config schemas and defaults
    ├── dashboard-contracts/  Typed calls between the dashboard and the bot
    ├── database/         Prisma schema and generated Kysely types
    ├── discord-core/     Our own small Discord API and gateway client
    ├── plugins/          Plugin API contracts shared by the API and the bot
    ├── regex/            Memory-bounded native matching (Rust, via Node-API)
    ├── responses/        The editable message templates and their compiler
    ├── rpc/              Typed request/response calls over Redis
    ├── storage/          Cloudflare R2 storage for transcript media
    ├── transcripts/      Transcript contracts and encryption
    └── utils/            Durations, constants, and regex helpers
```

Each folder has its own README covering what it does, how to run it, and how to check it. For how the pieces fit together, read [ARCHITECTURE.md](ARCHITECTURE.md).

## Running it locally

You'll need:

- [Bun](https://bun.sh) (the version pinned in [package.json](package.json)) for installing and running scripts
- Node.js, which actually runs the TypeScript apps
- PostgreSQL and Redis
- A Rust toolchain plus your platform's native linker, for the Rust services and `pkg/regex`

Install and set up your config files:

```sh
bun install
cp repaint/backend/bot/.env.example repaint/backend/bot/.env
cp repaint/backend/gateway/.env.example repaint/backend/gateway/.env
cp repaint/message-ingestion/.env.example repaint/message-ingestion/.env
cp repaint.config.example.yml repaint.config.yml
```

At minimum the bot wants `BOT_TOKEN`, `DATABASE_URL` and `GATEWAY_REDIS_URL`. The gateway wants the same token and Redis URL, and the message store wants the Redis URL too. Everything else in the `.env.example` files is optional and explained inline.

Apply the migrations to a **development** database and build everything:

```sh
bun run prisma:deploy
bun run prisma:generate
bun run compile
```

Then start things in this order, each in its own terminal:

1. The [automod engine](repaint/automod-engine/README.md) and the [message store](repaint/message-ingestion/README.md), using `cargo run --release` from their folders
2. The gateway: `node --enable-source-maps repaint/backend/gateway/dist/index.js`
3. The bot: `node --enable-source-maps repaint/backend/bot/dist/index.js`

Run the bot from the repository root so it finds `repaint.config.yml`. The dashboard, transcript viewer, media service and Plugin API are all optional; their READMEs explain how to add them.

## Running it with Docker

[`docker-compose.yaml`](docker-compose.yaml) runs the whole stack. PostgreSQL and Redis aren't included, so bring your own and point the URLs at them.

```sh
cp .env.example .env   # one file for every service, grouped by service
docker compose up -d --build
```

The optional apps sit behind Compose profiles. List the ones you want in `COMPOSE_PROFILES`: `dashboard`, `transcripts`, `website`, `api`, `media`. Locally, `docker-compose.override.yaml` is picked up automatically and publishes the web apps on `127.0.0.1`.

The compose file also has notes for deploying on [Dokploy](https://dokploy.com), which is what Repaint runs on.

## Day-to-day commands

All from the repository root:

| Command                   | What it does                                          |
| ------------------------- | ----------------------------------------------------- |
| `bun run compile`         | Builds every workspace, dependencies first            |
| `bun run typecheck`       | Typechecks every workspace                            |
| `bun run lint`            | Runs oxlint everywhere                                |
| `bun run format`          | Formats everything with Prettier (this writes files!) |
| `bun run prisma:generate` | Regenerates database types from the Prisma schema     |
| `bun run prisma:deploy`   | Applies new migrations to the database in `.env`      |

To narrow anything to one workspace, use Turbo's filter, e.g. `bun run compile --filter=@repaint/repaint`.

## Contributing

Pull requests are welcome. Have a read of [CONTRIBUTING.md](CONTRIBUTING.md) first; it's short. Found a security problem? Please follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## License

Repaint is licensed under the [GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a public service, you need to share your changes.
