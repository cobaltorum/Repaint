<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>Automod engine</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

A Rust service that checks messages against each server's automod rules. The bot sends it every message, and the engine says which rules matched. Everything after that stays in the bot: punishing, logging and replying.

The crate and binary are called `repaint-automod`.

## How it works

- **Compile once, match many.** When a server's automod config changes, the engine compiles it into rule, scope, word-list and regex indexes. Messages are then matched against those indexes without recompiling anything.
- **One worker per guild.** Each guild is pinned to one worker thread, which owns that guild's compiled rules and its spam and cooldown windows. Messages from one guild are handled in order without any locking, and different guilds run in parallel.
- **Bounded work.** Regex and word matching is metered by operation count, using the shared matcher in [`packages/regex`](../../packages/regex/README.md). A trigger that runs out of budget is reported as _incomplete_, not as a non-match. Incomplete rules never punish, and the problem shows up in the dashboard's Error Log.
- **Fail open.** If a request times out or the engine is overloaded, the message goes through and the failure is recorded in the Error Log.

It talks to the bot over a Unix socket (or a named pipe on Windows) using the framing described in [ARCHITECTURE.md](../../ARCHITECTURE.md#bot-repaintbackendbot). The bot checks the protocol version when it connects. **Deploy the engine and the bot together whenever the protocol changes.**

Some numbers worth knowing:

- Up to 40 regex patterns, with a 512 KiB NFA budget and a complexity cap on nested repetition.
- 250,000 work units per message for regex, and the same again for word lists.
- Input is capped at 8,001 UTF-16 units. Longer content is rejected, never truncated.

## Running it

```sh
cd repaint/automod-engine
cargo run --release --locked
```

The service reads its settings from the environment (it doesn't load a `.env` itself). [`.env.example`](.env.example) lists them all:

| Variable                       | Default                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `AUTOMOD_SOCKET`               | `/run/repaint/automod.sock`, or `\\.\pipe\repaint-automod` on Windows                                    |
| `AUTOMOD_TCP`                  | Unset. Listen over TCP on this address instead of the socket, such as `[::]:7103`; needs `SERVICE_TOKEN` |
| `SERVICE_TOKEN`                | Unset. The secret, 32 to 1024 bytes, every TCP connection must open with; it must match the bot's        |
| `AUTOMOD_WORKERS`              | The machine's available parallelism (1–64)                                                               |
| `AUTOMOD_QUEUE_CAPACITY`       | 1,024 operations per worker                                                                              |
| `AUTOMOD_GUILD_QUEUE_CAPACITY` | 32 per guild, so one busy server can't fill a worker                                                     |

On a big host, start `AUTOMOD_WORKERS` at about the number of physical cores, and leave room for the bot and the other services.

## Checks

```sh
cargo test --locked
cargo check --all-targets --locked
cargo fmt --check
```
