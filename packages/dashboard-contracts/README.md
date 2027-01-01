<div align="center">
	<a href="../../README.md"><img src="../../frontend/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/dashboard-contracts</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The types the dashboard and the bot share: what the bot's routes take and return, and the `BotRoutes` map of every route.

## Adding a route

1. Add it to the core, in `backend/core/src/lib/dashboard`: its path, the access it needs, and what it does.
2. Describe what it takes and returns in `src/Routes.ts`. Nothing checks that the two agree, so change them together.

The dashboard calls a route by its method and path, with types from the map:

```ts
const state = await callBot("GET /guilds/:guildId/state", { guildId, actor });
```

## Rules of the road

- Path parameters fill the path. `actor` travels in the `x-repaint-user` header. A GET sends the rest as JSON in `?input=`, anything else as its body.
- The bot validates every request against the route's types and the settings' rules.
- The bot checks the `actor`'s access before running a guild route, so the dashboard doesn't check before calling.
- Nothing retries a change after a timeout, because it may have gone through. Check the saved state before retrying.

## Checks

```sh
bun run --cwd packages/dashboard-contracts typecheck
bun run --cwd packages/dashboard-contracts lint
```
