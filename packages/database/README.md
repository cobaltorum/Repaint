<div align="center">
	<a href="../../README.md"><img src="../../frontend/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/database</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

The PostgreSQL schema and the types generated from it. Importing this package never opens a connection; each app owns its own.

```ts
import { InfractionAction, normalizePostgresSslMode } from "@repaint/database";
```

## The schema

`prisma/schema.prisma` is the source of truth. The `prisma-kysely` generator turns it into `src/Schema.ts` (Kysely table types) and `src/Enums.ts`, and `scripts/Catalog.ts` writes `src/Catalog.ts`: every table, its key and its columns' kinds, for code that builds queries at runtime, such as the dev panel's query builder. The catalog is checked against `Schema.ts`, so it fails typecheck if the two drift. Don't edit those three by hand; change the schema and regenerate. The Rust tables are generated too: run `UPDATE_TABLES=1 cargo test -p repaint-database tables` after adding a migration. Apps query with Kysely, and Prisma is only used for the schema tooling.

From the repository root:

| Command                   | What it does                                      |
| ------------------------- | ------------------------------------------------- |
| `bun run prisma:validate` | Checks the schema                                 |
| `bun run prisma:generate` | Regenerates the types. Doesn't touch the database |
| `bun run prisma:migrate`  | Writes a migration for a schema change            |
| `bun run prisma:deploy`   | Applies the migrations a database hasn't had yet  |

The Prisma config reads `DATABASE_URL` from `backend/core/.env`. **`prisma:migrate` and `prisma:deploy` change whatever database that points at**, so double-check it before running against anything real. Write migrations against a throwaway database; `prisma:migrate` may reset the one it runs on.

## Migrations

`prisma/migrations` holds every change to the database, oldest first. They're built into the core, which applies any the database hasn't had each time it starts, and doesn't start if one fails. Other services can deploy before the bot does, so a migration must still work with the code already running. `bun run prisma:deploy` applies them by hand, for a database the bot doesn't start against. Never edit a migration that has been applied anywhere; write a new one.

## Record IDs

Records people refer to, such as infractions, reports, ban requests and cases, are numbered from 1 in each server: `Warn #42` is the 42nd infraction in that server. Their tables use `@@id([guild_id, id])`. The core counts them in the `IdCounter` table; inside a transaction the count is only taken if the transaction commits. Every query by one of these IDs must also filter by `guild_id`, since another server has a record with the same number.

Stored messages aren't in PostgreSQL; the relay (`backend/relay`) keeps them.

## Checks

```sh
bun run --cwd packages/database typecheck
bun run --cwd packages/database lint
```
