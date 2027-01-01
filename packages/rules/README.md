<div align="center">
	<a href="../../README.md"><img src="../../frontend/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/rules</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The settings' rules for the dashboard and dev panel. They're written once, in Rust (`crates/config`), and run here as WebAssembly, so the frontends and the bot always agree without asking each other.

| Import                   | What it has                                                                   |
| ------------------------ | ----------------------------------------------------------------------------- |
| `@repaint/rules`         | Types, choices and small helpers. No WebAssembly                              |
| `@repaint/rules/browser` | The checks some editors need while someone types. Call `loadChecks()` first   |
| `@repaint/rules/server`  | Everything else: checking whole settings, templates, command lists. Node only |

`src/Generated.ts` is written from the rules. After changing them, from the repository root:

```sh
UPDATE_RULES=1 cargo test -p repaint-rules
```

## Building

```sh
bun run --cwd packages/rules compile
```

It needs Rust with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`). `bun run bundle` builds only the TypeScript, when `wasm/` is already there.

To add a function, write it in `crates/rules-wasm/src` and give it a typed wrapper in `src/browser.ts` or `src/server.ts`. Anything in the browser's build is downloaded by everyone who opens those pages, so keep it small.
