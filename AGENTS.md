# Working on Repaint with an agent

This branch ports Repaint's backend from TypeScript to Rust. **The TypeScript version on `main` decides what's correct**: read the code there before porting a feature, and match what it does, including its limits, permission checks, error handling and wording.

See [DEVELOPMENT.md](DEVELOPMENT.md) for where things are and how to run them, and [ARCHITECTURE.md](ARCHITECTURE.md) for how they fit together.

## Commands

```sh
cargo build
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check

bun install
bun run compile      # the frontends and their packages; typecheck, lint and test work the same way
bun dev              # relay, media, core and dashboard
```

The relay's, core's and database's tests need Docker running: they start their own Redis and PostgreSQL. The media service's tests need ffmpeg and Linux, so elsewhere run them in Docker:

```sh
cargo test --workspace --exclude repaint-media
docker build -f backend/media/Dockerfile --target test .
```

## Where code goes

Keep it compact: fewer, fuller files.

- `backend/core/src` has `commands`, `components`, `events` and `arguments.rs`. Everything else the core does is in `src/lib`, and its tests are in `src/tests`.
- **One file per feature** in `src/lib`, with its types, logic, jobs and Discord messages. Its queries are a `mod queries` at the end of the same file.
- A feature becomes a folder only when one file would pass about 1,200 lines, and then it gets a few big files, not many small ones.
- One file per command. Menu commands and close relatives share one, such as `/note` and the menu that adds a note. Components share one per feature.
- No file for a single helper: it goes in the feature that uses it, or in `utils.rs` when several do.
- A crate only when more than one program uses the code, or for generated code that would slow down every build, such as the database's tables.

## Rules

- **Only the relay touches stored messages.** Everything else asks it over its socket.
- **Record IDs count from 1 in each server.** Every query by one also filters by `guild_id`.
- **The main database's schema doesn't change**, so the TypeScript version can still be put back.
- **Tests never use a real database.** They use throwaway containers, never `DATABASE_URL`.
- **User-facing text goes through the responses crate**, so server owners can edit it. Users are written as mention (`id`).
- **Tokens, keys and message content stay out of logs and crash reports.**
- **Images flagged as sexual, or not screened yet, are never stored or reposted as our own copies.**
- No `unwrap` on anything that can fail while running.
- Names say what something is in plain words. Comments explain the why the code can't show.

## Matching the TypeScript version

Where Rust has to answer exactly as TypeScript did, a crate's `tests/record.ts` runs the TypeScript code and saves its answers in `recorded.json`, and `tests/recorded.rs` compares. To record again, with the `main` branch checked out and installed in another folder:

```sh
bun crates/text/tests/record.ts <that folder>
```

## Changing the database

Prisma owns the schema, in `packages/database`. The core applies missing migrations when it starts. After adding one, write the Rust tables again:

```sh
UPDATE_TABLES=1 cargo test -p repaint-database tables
```

## Changing settings, commands or default messages

The frontends and docs have lists made from the Rust code. Tests fail when they're out of date. Write them again:

```sh
UPDATE_RULES=1 cargo test -p repaint-rules
UPDATE_REFERENCE=1 cargo test -p repaint-core reference
```

The dashboard's routes in `packages/dashboard-contracts/src/Routes.ts` are written by hand. Nothing checks them against the core, so change both together. TypeScript follows [CODE_STYLE.md](CODE_STYLE.md), and Rust follows [RUST_STYLE.md](RUST_STYLE.md).

## Commits

One line in the imperative, ending with a full stop. Commit only when asked to.
