# Architecture

Repaint started as one big bot process. Over time the parts that were slow, stateful, or risky to restart moved out into their own services. This page explains what each piece does, how they talk to each other, and why things are split the way they are.

## The big picture

```text
                       Discord
                          │  gateway (WebSocket)
                          ▼
                ┌───────────────────┐
                │  backend/gateway  │  the only thing connected to Discord's gateway
                └─────────┬─────────┘
                          │  Redis Streams, one per shard
          ┌───────────────┼──────────────────────┐
          ▼               ▼                      ▼
┌──────────────────┐ ┌─────────────┐  ┌──────────────────┐
│ message-ingestion│ │ backend/bot │  │ media-ingestion  │
│   SQLite/shard   │ │             │  │   R2 uploads     │
└────────▲─────────┘ └──┬───────┬──┘  └────────▲─────────┘
         └── socket ────┘       └──── socket ───┘

  dashboard ──┐                      ┌── api  (public Plugin API)
              └── HTTP ── bot ── Redis RPC ──┘
  website ── PostgreSQL (transcripts, read-only) + R2
  devpanel ── PostgreSQL + Redis   (for the people who run Repaint)
```

PostgreSQL holds everything durable: guild configuration, infractions, reports, transcripts and so on. Redis carries the gateway streams, the Plugin API's calls to the bot, and the dashboard's sessions. Cloudflare R2 holds transcript media.

## The pieces

### Gateway (`repaint/backend/gateway`)

The gateway owns every Discord shard and does almost nothing else. It writes each shard's events to a Redis Stream (`<namespace>:{shard:<id>}:stream`) using `GatewayRelay` from `packages/discord-core`.

Because the gateway connection lives here and not in the bot, **restarting or redeploying the bot never reconnects to Discord**. A fresh bot worker restores its cache from a checkpoint and replays the stream from there. Shard ownership is held with a Redis lease (15 seconds), so two gateways can't publish for the same shard.

### Bot (`repaint/backend/bot`)

This is where Repaint's behaviour lives: commands, components, event handlers, infractions, reports, logging, quick actions, custom commands, detection and so on. It reads the gateway streams through `packages/discord-core`, which turns raw payloads into typed structures and keeps a bounded cache.

The bot hands specialised work off to the services below over sockets: Unix sockets, named pipes on Windows, or TCP with a shared `SERVICE_TOKEN` when the services run on separate machines, as they do on Railway. All three use the same framing: a 4-byte length, a 1-byte opcode, a 4-byte request ID, then a MessagePack payload. The bot checks each service's protocol version when it connects, so deploy them together when a protocol changes.

Automod runs inside the bot, in [`packages/automod-rs`](packages/automod-rs/README.md): Rust compiled into the bot's executable. It compiles each guild's rules into matchers once, then inspects messages on threads of its own, one for each core, so the event loop never waits on a rule. Each guild sticks to one thread, so spam windows and cooldowns stay ordered. Regex work is metered by operation count, so a nasty pattern can't stall a thread.

### Message store (`repaint/message-ingestion`)

A Rust service that keeps every message the bot sees, in one SQLite file per shard. It reads the gateway streams itself, with its own cursor saved in the same transaction as the messages. That means a crash loses nothing, and messages keep being stored while the bot restarts. The bot asks it for messages over a socket when it needs them for logs, purges, searches or transcripts.

Since the bot and the store read the stream independently, the store uses a short _read barrier_: if a lookup misses, it waits until it has caught up to the stream's current head before answering. The bot won't start without this service either.

### Media service (`repaint/media-ingestion`)

Optional. A Rust service that does two jobs:

- It uploads attachments to R2 as they arrive, because Discord's attachment links expire. When a transcript is saved, the bot promotes the attachments it shows from `buffer/` to `media/`.
- It reads images and videos into JPEG frames for AI Auto Moderation.

Every decode runs in a sandboxed child process, since anyone can upload a file. Without this service, transcripts keep Discord's links and media goes unchecked.

### Dashboard (`repaint/dashboard`)

A TanStack Start app that handles Discord OAuth and every settings page. It has no database connection at all. Instead it calls the bot's internal HTTP API. Each route is a file under the bot's `src/routes`, and `bun run routes:generate` writes their types into `packages/dashboard-contracts` for the dashboard. The bot sends each call to the worker that owns the guild's shard (today one process owns them all, see `src/Workers.ts`), and checks the acting user's access on every call.

### Website (`repaint/website`)

The public site at `paint.blue`: the home page, docs, privacy policy and terms, plus the transcript viewer. It's server rendered for link embeds. It never talks to the bot; it only reads transcripts and stores erasure requests, each with a database login of its own. See its [README](repaint/website/README.md).

### Transcript viewer (in `repaint/website`)

Purges produce transcripts. The bot compresses the messages and encrypts them with AES-256-GCM under a fresh key, then stores only the ciphertext in PostgreSQL. The key goes in the link's `#fragment`, which browsers never send to the server. The website serves the ciphertext at `/t/<id>` and the browser decrypts it.

The viewer uses a read-only database role that can only see the transcript tables.

### Plugin API (`repaint/api`)

Optional. A small public HTTP service that third-party apps call to send Repaint signals. It validates the shape and size of requests, rate-limits by address, and forwards everything else to the bot over its own Redis, separate from the dashboard's.

### Developer panel (`repaint/devpanel`)

For the people who run Repaint, not for server owners. It runs SQL against the database, changes servers' plans and handles data erasure requests, behind Discord sign-in plus an authenticator code, and records everything done in it. It keeps its sessions in Redis and talks to nothing else. Read [its README](repaint/devpanel/README.md) before changing how signing in works.

## Configuration, in layers

| Layer       | Where it lives                                     | Validated by           |
| ----------- | -------------------------------------------------- | ---------------------- |
| Process     | Each app's `.env` (or one root `.env` for Compose) | The app's own `Env.ts` |
| Instance    | `repaint.config.yml`                               | `packages/config`      |
| Guild, user | PostgreSQL, edited through the dashboard           | `packages/config`      |

Guild configuration is validated and compiled into a snapshot (`GuildConfig`) when it's loaded. Handlers read that snapshot rather than touching the database. Every message Repaint sends goes through `packages/responses`, which compiles each guild's templates once and renders them per use. That's what makes all of Repaint's replies, logs and DMs editable.

## Trust boundaries

- **The bot's dashboard API is trusted.** Anything holding `DASHBOARD_API_TOKEN` can claim to act as any user, so keep the port off the internet and the token secret.
- **Redis is trusted.** Anything that can publish on the plugin RPC channels can claim to act as a user, and anything that can read the gateway streams sees private Discord data. Keep Redis private and give each service its own ACL user. The Plugin API in particular gets a user limited to the plugin channels.
- **The bot re-checks access.** Even for calls from the dashboard, the bot checks Discord membership and dashboard grants before it returns or changes anything.
- **Transcript links are the credential.** Anyone with a full link can read that transcript until it expires. The server never sees the key.
- **Uploaded files are hostile.** The media service decodes them in resource-limited child processes, in a read-only container with no capabilities.

## Why so many languages?

TypeScript is where the product logic lives, because it changes often and shares types with the dashboard. Rust is used where throughput and memory predictability matter: matching every message against every rule, writing every message to disk, and poking at untrusted media. `packages/regex` bridges the two, so the bot and `packages/automod-rs` use exactly the same matcher.
