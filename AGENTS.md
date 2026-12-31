# Working on Repaint with an agent

This branch ports Repaint's backend from TypeScript to Rust. **The TypeScript version on `main` decides what's correct**: read the code there before porting a feature, and match what it does, including its limits, permission checks, error handling and wording.

See the [README](README.md) for where things are.

## Commands

```sh
cargo build
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

The relay's, core's and database's tests need Docker running: they start their own Redis and PostgreSQL. The media service's tests need ffmpeg and Linux, so elsewhere run them in Docker:

```sh
cargo test --workspace --exclude repaint-media
docker build -f backend/media/Dockerfile --target test .
```

## Where code goes

- One folder per feature, holding its logic and its own `queries.rs`. No layer folders and no catch-all `types.rs`.
- One file per command, component, event and route.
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

## Commits

One line in the imperative, ending with a full stop. Commit only when asked to.
