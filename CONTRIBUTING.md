# Contributing

Thanks for wanting to help out! This page covers how the repo is laid out, the style we stick to, and what a good pull request looks like. Get things running with [DEVELOPMENT.md](DEVELOPMENT.md) first, and skim [ARCHITECTURE.md](ARCHITECTURE.md) if you're touching more than one service.

## Where things go

- **Something that runs** (an app or service) lives in `repaint/<name>`. The bot and the gateway live together under `repaint/backend/`.
- **Code shared by more than one of those** lives in `packages/<name>`. If only one app uses it, it belongs in that app.
- **In the bot**, each feature gets one file in `src/lib/`. That file holds its manager, types, queries, messages and dashboard handlers. A feature only becomes a folder once a single file would pass roughly 1,200 lines. Commands, components and gateway listeners each get their own file under `commands/`, `components/` and `events/`.
- **Messages the bot sends** go through `packages/responses`, so server owners can edit them. Please don't hardcode user-facing text.

Package names don't always match folder names (the bot is `@repaint/repaint`). Check the `package.json` when filtering.

## Style

Prettier and oxlint handle most of this: tabs, double quotes, semicolons, no trailing commas, 100 columns. The full guide is [CODE_STYLE.md](CODE_STYLE.md), and [AGENTS.md](AGENTS.md) covers working with an AI agent. The short version, beyond what the tools enforce:

- Write code in reading order: gather inputs, check requirements, do the thing, return. Separate those steps with blank lines and prefer early returns over nesting.
- Use classes when something owns state or plugs into the handler framework. Otherwise, plain functions.
- Always write `public` or `private` on class members.
- Name TypeScript files in PascalCase, except `index.ts`.
- Use JSDoc to explain the contract (what it expects, what it guarantees), not to repeat the function name.
- When a function would take a long list of positional arguments, pass a `data` object instead.
- Import shared bot clients from `Runtime.ts`. Importing `index.ts` starts the bot.
- When simplifying code, keep its limits, permission checks and error handling.

### Errors

There are two kinds of failure, and they go to different places:

- **Problems a server owner can fix**, like a missing permission, a deleted webhook or a broken template, go to the dashboard's Error Log. Use the bot error helpers, which explain the cause and suggest a fix. These never include message content, webhook URLs or credentials.
- **Bugs and anything unexpected** go through `captureError`, which logs them and reports them to Sentry.

## Checking your change

Build the workspace you changed (Turbo builds its dependencies first), then typecheck and lint it:

```sh
bun run compile --filter=@repaint/repaint
bun run --cwd repaint/backend/bot typecheck
bun run --cwd repaint/backend/bot lint
```

Swap in the workspace you're working on. Some workspaces have tests too, written with [Vitest](https://vitest.dev) (`bun run --cwd <workspace> test`, or `bun run test` for all of them), and the Rust ones use `cargo test`, `cargo clippy` and `cargo fmt --check`.

A few things to watch out for:

- **The bot's detection tests need `TEST_DATABASE_URL`**, a PostgreSQL server where they can create and drop databases. Use a throwaway one. Without it they're skipped.
- **Changing the Prisma schema?** Run `bun run prisma:generate`, then `bun run prisma:migrate` against a throwaway database to write the migration. Commit both. Don't edit generated files or applied migrations by hand.
- **Renaming or deleting a handler?** The bot loads handlers from `dist/`, and compiling doesn't clean it, so delete the stale `.js` yourself.

## Commits

Write commit messages as a short, imperative sentence, starting with a capital and ending with a period:

```text
Add evidence tracking to infractions.
Fix webhook avatars falling back to the default.
Split purge notifications from purge logs.
```

No `feat:`/`fix:` prefixes, no lists of changed files. Add a body when the _why_ isn't obvious, or when deploying it needs an extra step. Keep one logical change per commit.

## Pull requests

Keep each PR focused on one change. Titles follow the commit style. The [PR template](.github/pull_request_template.md) asks for three things:

- **Summary:** the problem and what changes for users.
- **Changes:** the notable implementation bits. Call out schema, config, protocol or environment changes explicitly.
- **Validation:** the checks you actually ran, and anything you couldn't check.

Before asking for a review, read your own diff top to bottom and strip out anything unrelated or left over from debugging. If it's not finished, open it as a draft.

Repaint hasn't had a stable release yet, so breaking config changes are fine. Just say what someone deploying it needs to do. Don't add compatibility shims unless they're actually needed.

## Issues

For bugs, tell us what happened, what you expected, and how to make it happen again. Logs help a lot, but **remove tokens, webhook URLs, database credentials and private message content** before posting.
