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

Every endpoint the dashboard calls on the bot, written once and shared by both sides. It also holds the guild-state types those calls return and the Error Log types.

## Adding an endpoint

1. Define it with `defineEndpoint` in `src/Contracts.ts`, named `<call>Endpoint` (e.g. `guildStateEndpoint`). Use GET for reads and POST for changes, and put guild endpoints under `/guilds/:guildId/`.
2. Write the handler as a function in the bot feature file it belongs to, under `repaint/backend/bot/src/lib`.
3. Register it in the bot's `src/DashboardApi.ts`, saying what access it needs.

The request and response types flow to both sides from the endpoint:

```ts
const state = await callBot(guildStateEndpoint, { guildId, actor });
```

## Rules of the road

- `guildId` fills the path and picks the bot worker that owns the guild's shard. `actor` travels in the `x-repaint-user` header. A GET sends the rest as JSON in `?input=`, a POST as its body.
- The bot validates every request and response against the endpoint's schemas.
- The bot checks the `actor`'s access before returning anything protected, so the dashboard doesn't check before calling.
- Nothing retries a change after a timeout, because it may have gone through. Check the saved state before retrying.

## Checks

```sh
bun run --cwd packages/dashboard-contracts typecheck
bun run --cwd packages/dashboard-contracts lint
```
