<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/config</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The shapes of Repaint's settings: guild config, user config and `repaint.config.yml`. Each one is a zod schema with its defaults, plus the metadata the dashboard needs to show and limit them (tiers, setting requirements, command info and so on).

It only validates. It doesn't load anything from the database or cache anything, which is the bot's and dashboard's job.

```ts
import { GuildConfigSchema, DefaultGuildConfig } from "@repaint/config";

const result = GuildConfigSchema.safeParse(input);
if (!result.success) throw new Error(result.error.message);

const defaults = structuredClone(DefaultGuildConfig); // never mutate the shared defaults
```

## What's where

| Path                                                          | What's there                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------- |
| `Schema.ts`                                                   | The top-level guild, user and instance schemas and defaults |
| `automod/`, `detection/`, `custom-commands/`, `dictionaries/` | Schemas (and checks) for the bigger features                |
| `Logging.ts`                                                  | Logging categories and destinations                         |
| `Commands.ts`                                                 | Built-in command metadata the dashboard shows               |
| `Tiers.ts`, `TierLimits.ts`                                   | What each tier gets                                         |
| `Dashboard.ts`                                                | Dashboard access and grants                                 |

Changing a schema doesn't migrate anything. Repaint is pre-release, so breaking changes are fine, but say what changed in your PR.

## Checks

```sh
bun run --cwd repaint/pkg/config typecheck
bun run --cwd repaint/pkg/config lint
bun run --cwd repaint/pkg/config test
```
