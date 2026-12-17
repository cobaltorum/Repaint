# Working on Repaint with an agent

Read these before changing code:

- [DEVELOPMENT.md](DEVELOPMENT.md): how to run Repaint locally and the day-to-day commands.
- [CONTRIBUTING.md](CONTRIBUTING.md): where things go, how errors are reported, what a good pull request looks like.
- [CODE_STYLE.md](CODE_STYLE.md): the full code style. Follow it for every new or changed line.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the services fit together, when a change crosses more than one.
- The README of the app you're changing, such as [repaint/backend/bot/README.md](repaint/backend/bot/README.md).

## Where things are

| Path                      | What's there                                                          |
| ------------------------- | --------------------------------------------------------------------- |
| `repaint/backend/bot`     | The Discord bot (`@repaint/repaint`)                                  |
| `repaint/backend/gateway` | The Discord gateway                                                   |
| `repaint/dashboard`       | The dashboard, dashboard.paint.blue (`@repaint/dashboard`)              |
| `repaint/website`         | The public site, paint.blue                                             |
| `repaint/transcripts`     | The transcript viewer                                                 |
| `repaint/devpanel`        | The developer panel (`@repaint/devpanel`); read its README first      |
| `repaint/api`             | The Plugin API                                                        |
| `repaint/v1-migrator`     | The one-time job that moves servers from v1                           |
| `repaint/pkg/*`           | Shared packages: config, database, responses, discord-core and others |

Package names don't always match folder names. Check `package.json` before filtering a command.

## Commands

Run them from the repository root.

```sh
bun install
bun run compile --filter=<package>          # builds it and the packages it depends on
bun run --cwd <path> typecheck
bun run --cwd <path> lint
bun run --cwd <path> test
bunx prettier --write <files>
```

## Things that catch agents out

- **Packages are used from their build.** Apps import `repaint/pkg/*` from each package's `dist/`. After changing a package, compile it before typechecking anything that uses it, or you'll see its old types.
- **The database schema is `repaint/pkg/database/prisma/schema.prisma`.** Change it there and run `bun run prisma:generate`, which rewrites `Schema.ts` and `Enums.ts` and touches no database. Never edit those two files by hand. A schema change also needs a migration: run `bun run prisma:migrate` against a **throwaway** database to write it into `prisma/migrations`, and commit it. Never run `prisma:migrate` or `prisma:deploy` against a real database unless you're asked to; the bot applies new migrations when it starts, but other services can deploy first, so a migration must work with the code already running.
- **Record IDs count from 1 in each server.** Infractions, reports, cases and the rest use `@@id([guild_id, id])`, and get their ID from `nextId` in `@repaint/database`. Every query by one of these IDs must also filter by `guild_id`.
- **Tests never touch a real database.** The detection tests read only `TEST_DATABASE_URL`, pointed at a throwaway server, and skip without it. Never point tests at `DATABASE_URL`.
- **User-facing text goes through `repaint/pkg/responses`**, so server owners can edit it. Don't hardcode messages. In default templates, write a user as `${target_mention} (\`${target_id}\`)`.
- **The bot loads handlers from `dist/`**, and compiling doesn't clean it. If you rename or delete a handler, delete its old compiled file.
- **AI features are configured under Auto Moderation > AI Auto Moderation** and are named that way in the UI.
- **Calibrate before calling something off-style.** Count how the surrounding code does it first. Main uses brace-less single-statement `if` bodies, two-level ternaries and some PascalCase constants on purpose.

## How to work

- Make the smallest change that fully solves the task, and finish every part it touches: callers, tests, docs. Don't reformat or rename code you weren't asked to change.
- Keep limits, permission checks and error handling when you simplify or move code.
- Only add tests when the task asks for them.
- Before finishing, compile what you changed, then typecheck, lint and test the packages it affects.
- Don't commit unless you're asked to. Commit messages are one line in the imperative, ending with a full stop ("Add evidence tracking.", "Fix bad webhook avatars."), with no body and no `Co-Authored-By` or other trailer.
