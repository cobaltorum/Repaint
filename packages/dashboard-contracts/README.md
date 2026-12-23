<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/dashboard-contracts</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The types the dashboard and the bot share: what the bot's routes take and return, and the generated `BotRoutes` map of every route.

## Adding a route

1. Add a file under `repaint/backend/bot/src/routes`. Its path is the URL: folders and files starting with `$` are parameters, and PascalCase file names become kebab-case, so `routes/guilds/$guildId/cases/$caseId/Review.ts` answers `/guilds/:guildId/cases/:caseId/review`.
2. Export one `createRoute` per method, named for it (`GET`, `POST`, `PUT`, `PATCH` or `DELETE`). Each says the access it needs, parses its `params` and `input` with zod, and calls a function in the bot feature file it belongs to.
3. Run `bun run routes:generate`, which rewrites `src/Routes.gen.ts` from the route files, and commit it. A bot test fails when it's stale.

The dashboard calls a route by its method and path, with types from the map:

```ts
const state = await callBot("GET /guilds/:guildId/state", { guildId, actor });
```

A route may only take and return types the dashboard can import: ones from this package or another shared package. The generator stops and names any type that only the bot has.

## Rules of the road

- Path parameters fill the path, and `guildId` picks the bot worker that owns the guild's shard. `actor` travels in the `x-repaint-user` header. A GET sends the rest as JSON in `?input=`, anything else as its body.
- The bot validates every request against the route's schemas.
- The bot checks the `actor`'s access before running a guild route, so the dashboard doesn't check before calling.
- Nothing retries a change after a timeout, because it may have gone through. Check the saved state before retrying.

## Checks

```sh
bun run --cwd packages/dashboard-contracts typecheck
bun run --cwd packages/dashboard-contracts lint
```
