<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/utils</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Small helpers that more than one workspace needs: duration parsing, shared constants, and regex helpers on top of [`@repaint/regex`](../regex/README.md).

```ts
import { parseDuration, compileRegex } from "@repaint/utils";

parseDuration("30m"); // 1_800_000
parseDuration("30"); // 30_000 (bare numbers are seconds)
parseDuration("nope"); // null

const matcher = compileRegex("invite\\.example", { caseInsensitive: true });
```

The regex helpers use the native engine, not JavaScript's `RegExp`. Compile patterns when settings change and reuse them; don't compile inside a message loop.

Only put things here when several workspaces genuinely share them. If one app is the only user, the helper belongs in that app.

## Checks

```sh
bun run --cwd repaint/pkg/utils typecheck
bun run --cwd repaint/pkg/utils lint
```

Building this package builds the native regex addon, so you'll need Rust installed.
