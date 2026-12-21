<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Message store</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

A Rust service that keeps every message the bot sees, in one SQLite file per shard. The bot uses it for message logs, purges, searches and transcripts. The crate and binary are called `repaint-messages`.

## Why it's its own process

The bot used to queue messages in memory and flush them to SQLite every so often. A crash or deploy lost whatever was queued, the serialising ran on the bot's main thread, and the queue made the garbage collector miserable.

Now this service reads the [gateway](../backend/gateway/README.md)'s Redis streams directly, with its own cursor. The stream _is_ the queue. The cursor is saved in the same transaction as the messages it covers, so after a restart it carries on exactly where it stopped. Messages keep getting stored while the bot is down.

## How messages get in and out

- **New and deleted messages** come straight from the stream, in batches of up to `MESSAGES_BATCH_SIZE`, one transaction each.
- **Messages the bot fetched over REST** (a purge's channel history, for example) are sent over the socket. Ones it already has are skipped.
- **Edits** come from the bot over the socket, not from the stream, because the bot needs to log the old content first.
- **Expiry and cleanup** are triggered by the bot on its schedule, since retention rules live in PostgreSQL.

Embeds and components from the stream are stored exactly as Discord sent them (`format = 1`). The bot converts them with discord-core's own transformers when it reads them, so this service never has to mirror those transforms in Rust.

### The read barrier

The bot and the store read the same stream independently, so the bot can see a delete before the store has saved the create. When a lookup misses, the store checks the stream's newest entry, waits (for up to `MESSAGES_READ_BARRIER_MS`) until it has applied it, then looks again. Searches always wait. If the store is far behind, say right after an outage, it answers with what it has rather than blocking the bot.

## The socket protocol

The framing is the same as the other services' ([ARCHITECTURE.md](../../ARCHITECTURE.md#bot-repaintbackendbot)). Requests are positional MessagePack arrays. A reply's opcode is the request's opcode + 128, and errors use 255 with `[code, message]`.

| Op  | Request                                                                          |
| --- | -------------------------------------------------------------------------------- |
| 1   | Ping → `[protocolVersion]`                                                       |
| 2   | Insert `[messages]`                                                              |
| 3   | Get `[guildId, messageIds]`                                                      |
| 4   | Recent by author `[guildId, channelId, authorId, limit]`                         |
| 5   | Search by authors `[guildId, authorIds, channelIds, beforeId?, afterId?, limit]` |
| 6   | Update content `[guildId, messageId, content]`                                   |
| 7   | Mark deleted `[guildId, messageIds]`                                             |
| 8   | Delete expired `[shardIds, [[createdBefore, exceptGuildIds]]]`                   |
| 9   | Usage `[guildIds]`                                                               |
| 10  | Cleanup `[guildId, targetBytes, createdBefore?, shouldBypassOverflow]`           |
| 11  | Set full `[guildId, isFull, at]`                                                 |
| 12  | Take active guilds `[shardIds]`                                                  |
| 13  | Search a channel `[guildId, channelId, authorId?, fromId?, beforeId, limit]`     |

Error codes: 1 is an invalid request, 3 means overloaded, and 4 is an internal error.

## Running it

```sh
cp repaint/message-ingestion/.env.example repaint/message-ingestion/.env   # then fill it in
cd repaint/message-ingestion
cargo run --release --locked
```

Start it after the gateway and before the bot, which won't start without it. Run exactly one per deployment, since it owns every shard's file.

| Variable                        | Default                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `GATEWAY_REDIS_URL`             | required                                                                                                 |
| `GATEWAY_NAMESPACE`             | `repaint`                                                                                                |
| `SHARD_COUNT`                   | `1`                                                                                                      |
| `MESSAGES_SOCKET`               | `/run/repaint/messages.sock`, or `\\.\pipe\repaint-messages` on Windows                                  |
| `MESSAGES_TCP`                  | Unset. Listen over TCP on this address instead of the socket, such as `[::]:7101`; needs `SERVICE_TOKEN` |
| `SERVICE_TOKEN`                 | Unset. The secret, 32 to 1024 bytes, every TCP connection must open with; it must match the bot's        |
| `MESSAGES_DIRECTORY`            | `data/messages`                                                                                          |
| `MESSAGES_WORKERS`              | The smaller of 4 and the shard count (1–64)                                                              |
| `MESSAGES_BATCH_SIZE`           | `500` (1–5,000)                                                                                          |
| `MESSAGES_READ_BARRIER_MS`      | `1000` (0–10,000)                                                                                        |
| `MESSAGES_QUEUE_CAPACITY`       | `4096` requests per SQLite thread                                                                        |
| `MESSAGES_LOG_INTERVAL_SECONDS` | `300`; `0` turns the summary off                                                                         |

Files live at `MESSAGES_DIRECTORY/shards-<count>/<shard>.db`. Changing the shard count starts a fresh set of files, and the old folder is removed once its messages expire. The store is a cache, so losing it only means older messages can't show up in logs or transcripts.

## Reading the logs

Each line starts with a UTC timestamp and `INFO`, `WARN` or `ERROR`. Repeating failures, like Redis being down, are logged when they start, about once a minute while they last, and when they end. The periodic summary (`Last 5m 00s: stored ...`) turns into a `WARN` when something needs attention. That could be failures, timeouts, a shard falling behind, or no bot connected.

The one to really watch for is `stream was trimmed past its saved position`. It means the service was down longer than Redis kept the stream, so some messages were never stored.

## Checks

```sh
cargo test --locked
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```
