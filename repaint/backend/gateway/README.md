<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Gateway</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The gateway relay (`@repaint/gateway`). It's the only process that connects to Discord's gateway. It owns every shard and writes their events to Redis Streams, where the [bot](../bot/README.md), the [message store](../../message-ingestion/README.md) and the [media service](../../media-ingestion/README.md) read them.

Keeping the connection here means the bot can restart, crash or redeploy without reconnecting to Discord. A restarted bot restores its cache from a checkpoint and picks up the stream where it left off. The relay itself is a thin wrapper around `GatewayRelay` from [discord-core](../../../packages/discord-core/Gateway.md), so the interesting logic lives there.

## Running it

```sh
cp repaint/backend/gateway/.env.example repaint/backend/gateway/.env   # then fill it in
bun run compile --filter=@repaint/gateway
node --enable-source-maps repaint/backend/gateway/dist/index.js
```

In production it runs as one executable built by Bun's ahead-of-time compiler. `bun scripts/Aot.ts gateway` writes it to `dist/gateway-aot` after the compile above. The executable doesn't read `.env`, so its variables must be in the environment, as they are on Railway.

Start it before the bot or alongside it. The bot retries its first login while the relay identifies.

| Variable            | Default   | What it's for                                                |
| ------------------- | --------- | ------------------------------------------------------------ |
| `BOT_TOKEN`         | required  | The Discord bot token                                        |
| `GATEWAY_REDIS_URL` | required  | The Redis the bot and the Rust services read from            |
| `GATEWAY_NAMESPACE` | `repaint` | Prefix for every Redis key; must match everything reading it |
| `SHARD_COUNT`       | `1`       | Total shard count; this relay owns all of them               |
| `GATEWAY_STATUSES`  | `false`   | Asks for presences, so members' custom statuses can be read  |

Gateway intents are set in [`src/Runtime.ts`](src/Runtime.ts). The bot only ever sees the events the relay asked for.

## Things worth knowing

- **One relay per shard set.** Shards are held with a Redis lease. A second relay for the same shards won't start, and after a crash the lease frees up within 15 seconds.
- **It exits on fatal errors**, such as losing Redis or losing a shard lease, so run it under something that restarts it. Compose does.
- **Custom statuses are opt-in twice.** Both `GATEWAY_STATUSES=true` and `detection.statuses` in `repaint.config.yml` need to be on, and Discord has to have granted the presence intent. Until it has, the relay logs a warning and runs without it. Presences are heavily filtered before they reach the stream: only new custom statuses, in servers that read them, with per-server and per-shard rate limits. Turn statuses on in the bot before the relay.
- **Redis sees everything.** Discord events flow through it, and workers can send gateway commands through it, so keep it private.

## Checks

```sh
bun run --cwd repaint/backend/gateway typecheck
bun run --cwd repaint/backend/gateway lint
```
