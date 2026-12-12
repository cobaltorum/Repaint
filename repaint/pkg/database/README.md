# @repaint/database

The PostgreSQL schema and the types generated from it. Importing this package never opens a connection; each app owns its own.

```ts
import { InfractionAction, normalizePostgresSslMode } from "@repaint/database";
```

## The schema

`prisma/schema.prisma` is the source of truth. The `prisma-kysely` generator turns it into `src/Schema.ts` (Kysely table types) and `src/Enums.ts`. Don't edit those two by hand; change the schema and regenerate. Apps query with Kysely, and Prisma is only used for the schema tooling.

From the repository root:

| Command                   | What it does                                      |
| ------------------------- | ------------------------------------------------- |
| `bun run prisma:validate` | Checks the schema                                 |
| `bun run prisma:generate` | Regenerates the types. Doesn't touch the database |
| `bun run prisma:push`     | Makes the database match the schema, directly     |
| `bun run prisma:migrate`  | Prisma's development migration workflow           |

The Prisma config reads `DATABASE_URL` from `repaint/backend/bot/.env`. **`prisma:push` changes whatever database that points at**, so double-check it before running against anything real.

Stored messages aren't in PostgreSQL; the [message store](../../message-ingestion/README.md) keeps them.

## Checks

```sh
bun run --cwd repaint/pkg/database typecheck
bun run --cwd repaint/pkg/database lint
```
