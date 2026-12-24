<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/automod-rs</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Repaint's automod engine, written in Rust. The bot uses it through Node-API: it compiles a server's automod rules, then says which of them each message matches. Everything after that stays in the bot: punishing, logging and replying.

```ts
import { Automod } from "@repaint/automod-rs";

const automod = new Automod();
const rules = await automod.compile(JSON.stringify(config));
const { matches } = await rules.inspect(message);
```

## How it works

- **Compile once, match many.** `compile` turns a server's config into rule, scope, word-list and regex indexes. Messages are matched against those without recompiling anything. When the config changes, compile it again and let go of the old rules, which frees them.
- **Threads of its own.** `Automod` starts one thread for each core the process may use, so inspections run in parallel and never hold up the event loop. Each server's rules stay on one thread, along with their spam windows and cooldowns, so its messages are handled in order.
- **Bounded work.** Regex and word matching is metered by operation count, using the shared matcher in [`packages/regex`](../regex/README.md). A trigger that runs out of budget is reported in `limitedRuleIndexes`, not as a non-match.
- **Bounded waiting.** A server can have 32 messages waiting and a thread 1,024 jobs. Past that, or after a second, `inspect` throws an `AutomodError` with the code `overloaded`. The bot then lets the message through and records it in the dashboard's Error Log.
- **Contained failures.** If the engine panics, only that server's rules are lost. Calls throw an `AutomodError` with the code `failed`, and the bot compiles them again. Running out of memory still ends the whole process.

Some numbers worth knowing:

- Up to 40 regex patterns, with a 512 KiB NFA budget and a complexity cap on nested repetition.
- 250,000 work units per message for regex, and the same again for word lists.
- Input is capped at 8,001 UTF-16 units. Longer content is rejected, never truncated.

## Building

You'll need Rust and your platform's native linker. The addon is platform-specific, so build it on (or for) the machine that runs it. Don't copy a Windows `.node` file into a Linux image.

```sh
bun run --cwd packages/automod-rs build      # builds the addon for this machine
bun run --cwd packages/automod-rs typecheck
cargo test --manifest-path packages/automod-rs/Cargo.toml --locked
```
