# Contributing

Thanks for wanting to help out! This page covers how the repo is laid out, the style we stick to, and what a good pull request looks like. Get things running with [DEVELOPMENT.md](DEVELOPMENT.md) first, and skim [ARCHITECTURE.md](ARCHITECTURE.md) if you're touching more than one service.

## Where things go

- **Services** live in `backend/<name>`, and web apps in `frontend/<name>`.
- **Code shared by more than one program** lives in `crates/<name>` (Rust) or `packages/<name>` (TypeScript). If only one uses it, it belongs there.
- **In the core**, each feature gets one file in `src/lib`, with its types, logic, queries and messages. It only becomes a folder once a single file would pass roughly 1,200 lines. Commands, components and events have folders of their own in `src`.
- **Settings** and the rules they follow are written once, in `crates/config`. The dashboard runs the same rules as WebAssembly.
- **Messages the bot sends** go through `crates/responses`, so server owners can edit them. Please don't hardcode user-facing text.

## Style

`cargo fmt`, Clippy, Prettier and oxlint handle most of this. [RUST_STYLE.md](RUST_STYLE.md) is the guide for the Rust, [CODE_STYLE.md](CODE_STYLE.md) is the one for the TypeScript, and [AGENTS.md](AGENTS.md) covers working with an AI agent. In both languages:

- Write code in reading order: gather inputs, check requirements, do the thing, return. Prefer early returns over nesting.
- Use plain names that say what something is.
- Comments explain what the code can't show, such as why it's done this way.
- No `unwrap` on anything that can fail while running.
- When simplifying code, keep its limits, permission checks and error handling.

### Errors

There are two kinds of failure, and they go to different places:

- **Problems a server owner can fix**, like a missing permission, a deleted webhook or a broken template, go to the dashboard's Error Log, with the cause and a suggested fix. These never include message content, webhook URLs or credentials.
- **Bugs and anything unexpected** go through `App::report`, which logs them and sends them to Sentry.

## Checking your change

```sh
cargo clippy --all-targets -- -D warnings
cargo fmt --check
cargo test -p repaint-config          # the crates you changed
bun run --cwd frontend/dashboard typecheck
bun run --cwd frontend/dashboard lint
bun run --cwd frontend/dashboard test
```

A few things to watch out for:

- **Tests never use a real database.** They start throwaway containers, so Docker has to run.
- **Changing the Prisma schema?** Run `bun run prisma:generate`, then `bun run prisma:migrate` against a throwaway database to write the migration, and write the Rust tables again. Commit all of it. Don't edit generated files or applied migrations by hand.
- **Changing settings or commands?** Some files are generated from them. [DEVELOPMENT.md](DEVELOPMENT.md#day-to-day-commands) lists how to write them again.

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
