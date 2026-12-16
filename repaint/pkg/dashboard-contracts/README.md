<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/dashboard-contracts</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Every call the dashboard makes to the bot, written once and shared by both sides. It also holds the guild-state types those calls return and the Error Log types.

## Adding a call

1. Add an [`@repaint/rpc`](../rpc/README.md) contract to `src/Contracts.ts`, named `rpcRequest<Call>` (e.g. `rpcRequestGuildState`).
2. Write the handler as a function in the bot feature file it belongs to, under `repaint/backend/bot/src/lib`.
3. Register it in the bot's `src/Rpc.ts`.

The request and response types flow to both sides from the contract:

```ts
const state = await client.send(rpcRequestGuildState, { guildId, actor });
```

## Rules of the road

- Guild calls are routed to the bot worker that owns the guild's shard. `rpcRequestGuilds` goes to every worker, so call it with `client.broadcast`.
- The namespace is the Discord application ID, so two bots sharing a Redis don't hear each other.
- The bot checks the `actor`'s access before returning anything protected.
- Mutations (`saveConfig`, `createWebhook`, `redeemKey`) run at most once, even mid-deploy when two workers briefly share a shard. Nothing retries a mutation after a timeout, because it may have gone through. Check the saved state before retrying.

## Checks

```sh
bun run --cwd repaint/pkg/dashboard-contracts typecheck
bun run --cwd repaint/pkg/dashboard-contracts lint
```
