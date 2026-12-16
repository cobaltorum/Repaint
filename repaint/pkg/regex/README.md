<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/regex</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Repaint's native text matching, written in Rust. The bot uses it through Node-API, and the [automod engine](../../automod-engine/README.md) links it directly as a Rust crate. That way both match text in exactly the same way.

```ts
import { PatternMatcher } from "@repaint/regex";

const matcher = new PatternMatcher(["spam", "invite\\.example"], { caseInsensitive: true });

matcher.find("SPAM");
matcher.matchingPatternIndices("spam invite.example");
```

## What's inside

- **`PatternMatcher`** matches many patterns at once with `regex-automata`, and plain word lists with Aho–Corasick. Both are linear-time. Compilation has hard NFA and DFA size limits, and patterns past them are rejected up front.
- **The `automod` module** adds admission checks for automod patterns (`validateAutomodPattern` in Node) and work-metered matching, so a single message can't burn unbounded CPU.
- **The `disguises` module** reads text the way someone dodging a filter might write it: look-alike letters, hidden characters, leetspeak and spaced-out letters. Each one is its own switch, and a reading only ever _adds_ a way to match.

Rust consumers turn off default features to skip the Node-API binding.

## Building

You'll need Rust and your platform's native linker. The addon is platform-specific, so build it on (or for) the machine that runs it. Don't copy a Windows `.node` file into a Linux image.

```sh
bun run --cwd repaint/pkg/regex build      # builds the addon for this machine
bun run --cwd repaint/pkg/regex typecheck
cargo test --manifest-path repaint/pkg/regex/Cargo.toml --locked
```
