# Architecture

Repaint is three Rust services and three web apps. This page explains what each piece does, how they talk to each other, and why things are split the way they are.

## The big picture

```text
                 Discord
                    │  gateway (WebSocket)
                    ▼
          ┌──────────────────┐
          │  backend/relay   │  the only thing connected to Discord's gateway
          │  SQLite/shard    │  and the only thing that touches stored messages
          └──┬────▲───────┬──┘
   Redis     │    │       │  Redis Streams
   Streams   │    socket  │
             ▼    │       ▼
   ┌──────────────┴──┐  ┌───────────────┐
   │  backend/core   │  │ backend/media │
   │                 ├──►  R2 uploads   │
   └──▲───────────▲──┘  └───────────────┘
      │           │  socket
      │ :3008     │ :3004
  dashboard    apps that use the Plugin API

  website  ── PostgreSQL (transcripts, read-only) + R2
  devpanel ── PostgreSQL + Redis   (for the people who run Repaint)
```

PostgreSQL holds everything durable except messages: settings, infractions, reports, transcripts and so on. Redis carries Discord's events and the dashboard's sessions. Cloudflare R2 holds transcript media.

## The pieces

### Relay (`backend/relay`)

The relay owns every Discord shard and every stored message.

It writes each shard's events to a Redis Stream (`<namespace>:{shard:<id>}:stream`). Because the connection lives here, **restarting or redeploying the core never reconnects to Discord**. The relay saves its own session too, so it resumes after a restart. Shards are held with a Redis lease of 15 seconds, so two relays can't publish for the same one.

It stores the messages it sees in one SQLite file per shard, and the position in the stream is saved in the same transaction. That means a crash loses nothing, and messages keep being stored while the core restarts. Everything else asks the relay for messages over a socket: for logs, purges, searches and transcripts. If a lookup misses, the relay waits until it has caught up with the stream before answering.

Losing these files only means older messages can't show up in logs or transcripts.

### Core (`backend/core`)

This is where Repaint's behaviour lives: commands, moderation, automod, logging, custom commands, AI Auto Moderation and so on. It reads the streams into a cache of its own, which it can restore after a restart, and keeps each shard's events in order.

It also answers two kinds of HTTP calls:

- **The dashboard's**, on port 3008. Each comes with a secret and the user who's acting, whose access is checked every time.
- **The Plugin API**, on port 3004, which other apps call to send signals and read the cases they end up in. It's made for the internet: it limits calls by address and by app, and apps sign in with keys made in the dashboard.

The core won't start until it can reach the relay. It applies missing database migrations first, and doesn't start if one fails.

Regex work is metered by operation count, so a nasty pattern can't stall a thread.

### Media service (`backend/media`)

Optional. It does two jobs:

- It uploads attachments to R2 as they arrive, because Discord's attachment links expire. When a transcript is saved, the core promotes the attachments it shows from `buffer/` to `media/`.
- It reads images and videos into JPEG frames for AI Auto Moderation.

Every decode runs in a sandboxed child process, since anyone can upload a file. Without this service, transcripts keep Discord's links and media goes unchecked.

### How they talk

The services use Unix sockets, named pipes on Windows, or TCP with a shared `SERVICE_TOKEN` when they run on separate machines. A message is a 4-byte length, a 1-byte opcode, a 4-byte request ID, then MessagePack. The core checks each service's protocol version when it connects, so deploy them together when a protocol changes.

### Dashboard (`frontend/dashboard`)

A TanStack Start app that handles Discord OAuth and every settings page. It has no database connection at all, and calls the core instead. `packages/dashboard-contracts` lists the routes. Settings are checked with the core's own rules, which `packages/rules` runs as WebAssembly.

### Website (`frontend/website`)

The public site at `paint.blue`: the home page, docs, privacy policy and terms, plus the transcript viewer. It's server rendered for link embeds. It never talks to the bot; it only reads transcripts and stores erasure requests, each with a database login of its own. See its [README](frontend/website/README.md).

### Transcript viewer (in `frontend/website`)

Purges produce transcripts. The bot compresses the messages and encrypts them with AES-256-GCM under a fresh key, then stores only the ciphertext in PostgreSQL. The key goes in the link's `#fragment`, which browsers never send to the server. The website serves the ciphertext at `/t/<id>` and the browser decrypts it.

The viewer uses a read-only database role that can only see the transcript tables.

### Developer panel (`frontend/devpanel`)

For the people who run Repaint, not for server owners. It runs SQL against the database, changes servers' plans and handles data erasure requests, behind Discord sign-in plus an authenticator code, and records everything done in it. It keeps its sessions in Redis and talks to nothing else. Read [its README](frontend/devpanel/README.md) before changing how signing in works.

## Configuration, in layers

| Layer       | Where it lives                                     | Validated by    |
| ----------- | -------------------------------------------------- | --------------- |
| Process     | Each app's `.env` (or one root `.env` for Compose) | The app itself  |
| Instance    | `repaint.config.yml`                               | `crates/config` |
| Guild, user | PostgreSQL, edited through the dashboard           | `crates/config` |

Guild configuration is validated and compiled into a snapshot when it's loaded. Handlers read that snapshot rather than touching the database. Every message Repaint sends goes through `crates/responses`, which compiles each guild's templates once and renders them per use. That's what makes all of Repaint's replies, logs and DMs editable.

## Trust boundaries

- **The core's dashboard API is trusted.** Anything holding `DASHBOARD_API_TOKEN` can claim to act as any user, so keep the port off the internet and the token secret.
- **Redis is trusted.** Anything that can read the streams sees private Discord data, and anything that can write to them can pretend to be Discord. Keep Redis private and give each service its own ACL user.
- **The bot re-checks access.** Even for calls from the dashboard, the bot checks Discord membership and dashboard grants before it returns or changes anything.
- **Transcript links are the credential.** Anyone with a full link can read that transcript until it expires. The server never sees the key.
- **Uploaded files are hostile.** The media service decodes them in resource-limited child processes, in a read-only container with no capabilities.

## Why two languages?

Rust runs everything that stays connected, holds data in memory or reads what strangers send. It keeps memory low and predictable. The web apps stay in TypeScript, where React and its libraries are.
