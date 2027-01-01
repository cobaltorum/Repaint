# Rust Style

Use this guide when writing, editing or reviewing the Rust in `backend` and `crates`, by hand or with an agent. It's [CODE_STYLE.md](CODE_STYLE.md), the TypeScript guide, adapted to Rust: the same taste, with Rust's own conventions where the two languages differ. rustfmt handles layout and Clippy catches common mistakes, so this covers what they can't judge.

Where code goes is in [AGENTS.md](AGENTS.md). Keep changes within what was asked, and don't restyle code you aren't otherwise touching.

The examples are shortened from real code. They show one rule each and aren't meant to be copied whole.

## 1. The short version

1. Code reads from top to bottom: gather inputs, check them, act, answer.
2. Blank lines separate those steps.
3. Every value has a name that says what it is now, not what it was made from.
4. One `let` binds one thing.
5. Guards return early, so the main path stays shallow.
6. A function does one thing that its name describes.
7. Comments say why. Types, fields and functions that others use say what they are.

A typical operation:

```rust
pub async fn add_note(
    &self,
    settings: &GuildSettings,
    order: NoteOrder,
) -> Result<Reply, Failure> {
    let content = match check_content(&order.content) {
        Ok(content) => content,
        Err(key) => return settings.reply(key, object!({})),
    };

    let mut connection = self.database.get().await?;
    let note = queries::store(&mut connection, settings.id, order.target_id, content).await?;

    settings.reply("note.added", note.variables())
}
```

## 2. Blank lines

Put a blank line between the steps of an operation, and none inside a step. Keep a guard right under the value it checks. A function of more than about 15 lines with no blank line almost always hides its steps.

Avoid:

```rust
let guild_id = settings.id;
let (roles, denied) = settings.lock_rules();
let mut connection = self.database.get().await?;
let stored = queries::stored(&mut connection, channel.id).await?;
drop(connection);
let mut roles = self.existing_roles(guild_id, roles);
let reason = audit_reason("Unlocked", request);
self.write_overwrites(guild_id, channel, &changes, &reason).await?;
Ok(Outcome::Changed)
```

Prefer:

```rust
let guild_id = settings.id;
let (configured_roles, denied) = settings.lock_rules();
let mut roles = self.existing_roles(guild_id, configured_roles);

let mut connection = self.database.get().await?;
let stored = queries::stored(&mut connection, channel.id).await?;
drop(connection);

let reason = audit_reason("Unlocked", request);
self.write_overwrites(guild_id, channel, &changes, &reason).await?;

Ok(Outcome::Changed)
```

Separate functions, types and `impl` blocks with one blank line. Short fields and constants that belong together may stay together. Don't put a blank line after every statement, or just inside a block's braces.

A short function that is one thought needs none:

```rust
fn check_count(count: i64) -> Option<usize> {
    let count = usize::try_from(count).ok()?;
    (1..=MAX_PURGE_COUNT).contains(&count).then_some(count)
}
```

## 3. Names

| Kind | Convention | Examples |
| --- | --- | --- |
| Variables, parameters, fields, modules, files | `snake_case` | `guild_id`, `raw_duration`, `join_protection.rs` |
| Functions | `snake_case`, usually a verb | `parse_duration`, `store_infraction` |
| Types, traits, enum variants | `PascalCase` | `GuildSettings`, `Outcome::Changed` |
| Constants and statics | `UPPER_SNAKE_CASE` | `MAX_PURGE_COUNT` |
| Needed but unused | Leading underscore | `_interaction` |

- **Say what something is.** Avoid `data2`, `temp`, `own`, `done` and `it`. `data`, `options` or `found` are fine where the function already makes clear of what.
- **Booleans read well in an `if`:** `is_hidden`, `has_permission`, `can_manage`, `should_notify`. A function that returns one may also be a verb: `outranks`, `allows`. Name them positively, so that nobody reads `!is_not_allowed`.
- **Use verbs consistently:** `get` or a plain noun to look something up, `parse` to interpret, `check` to test requirements, `build` to construct, `format` to present, `store` to save, `is_`/`has_` to ask.
- **IDs end in `_id`** (`target_id`), and lists are plural (`role_ids`).
- **Put units in the name or the comment** when the type doesn't say: `half_life_ms`. Prefer `Duration` and `Timestamp` to plain numbers.
- **Name closure parameters after the thing:** `|member|`, `|(id, problem)|`. Not `|m|` or `|it|`.
- **Keep words whole.** `message` and `connection`, not `msg` and `conn`.

### Shadowing

Rust lets you use a name again. Do that only when it's the same thing with the doubt removed:

```rust
let Some(channel) = channel else {
    return Ok(Outcome::Unchanged);
};
let content = content.trim();
```

When the value becomes something else, it gets a new name.

Avoid:

```rust
let listed = channels.iter().take(LISTED);
let listed: Vec<_> = listed.map(|id| format!("<#{id}>")).collect();
let more = channels.len() - listed.len();
let listed = listed.join(", ");
```

Prefer:

```rust
let mentions: Vec<_> = channels
    .iter()
    .take(LISTED)
    .map(|id| format!("<#{id}>"))
    .collect();
let unlisted = channels.len() - mentions.len();
let list = mentions.join(", ");
```

## 4. Local values

**One `let` binds one thing.** Don't pack unrelated values into a tuple to save a line. Take a tuple apart only when something returned one.

Avoid:

```rust
let (guild_id, author_id) = (message.guild_id, message.author.id);
let (mut changed, mut skipped, mut failed) = (0, Vec::new(), Vec::new());
```

Prefer:

```rust
let guild_id = message.guild_id;
let author_id = message.author.id;

let mut changed = 0;
let mut skipped = Vec::new();
let mut failed = Vec::new();
```

**Name a value when the name adds something.** Don't cut one chain into several `let`s only so that each fits on a line: rustfmt wraps chains well. Do name a condition that stands for a rule:

```rust
let is_manageable = target.highest_role < executor.highest_role;
if !is_manageable {
    return settings.reply("punish.role_too_high", variables);
}
```

- Use `mut` only for what changes, and keep it close to where it does.
- Let Rust infer local types. Write the type where it decides what happens, as in `collect::<Vec<_>>()`, or where a reader couldn't tell.
- Repeated limits, durations and defaults are constants with a comment on what they limit. Write `28 * DAY`, not `2_419_200`, and large numbers with underscores.
- Write values into the string, `format!("<#{id}>")`, and keep expressions out of it.

## 5. Guards, branches and loops

Return early for what's missing, unsupported or refused.

```rust
let Some(executor) = &message.member else {
    return Ok(Reply::none());
};
if channel.is_hidden() {
    return Ok(Outcome::MissingPermission("View Channel"));
}
```

- **`if` for true and false, `match` for cases.** Clippy refuses `match is_open { true => …, false => … }`.
- **`if let` for one case, `let … else` for a guard, `match` for two or more that matter.**
- **List every variant** of our own enums when a new one should make someone think. Use `_` when the rest really are all the same.
- **No `else` after a `return`.**
- **Match arms stay short.** When one grows past about ten lines, it's a function.
- **Nest at most four levels** inside a function. Beyond that, return earlier or take a step out.
- **Use `let` chains** (`if is_ready && let Some(name) = name`) instead of nesting two `if`s.

Iterators are for turning values into values. Loops are for doing things.

```rust
let target_ids: Vec<_> = infractions
    .iter()
    .map(|infraction| infraction.target_id)
    .collect();

for request in requests {
    if request.resolved_at.is_some() {
        continue;
    }

    self.resolve(request).await?;
}
```

Use a `for` loop when there's an `await`, a `continue` or `break`, or a side effect. Don't use `map` for its side effects, or a `fold` where a loop is easier to read.

`map_or`, `then_some`, `and_then` and `filter` on an `Option` are good for one step. When it takes three to follow, use `match` or `let … else`.

## 6. Functions

**Split by step, not by length.** Take out a step when it has a name of its own, repeats, or mixes another concern into the function, such as building a message in the middle of a database change. A long list of fields or a flat `match` can stay long. Look for a step to take out once a function passes about 60 lines. Past 100, it needs a reason.

What's left is a function that reads like a summary:

```rust
pub async fn run_lockdown(
    &self,
    settings: &GuildSettings,
    order: LockdownOrder,
) -> Result<Reply, Failure> {
    if let Some(refusal) = self.refuse_lockdown(settings, &order)? {
        return Ok(refusal);
    }

    self.announce_start(settings, &order).await?;
    let changes = self.change_channels(settings, &order).await?;

    self.store_lockdown_end(settings, &order).await?;
    self.record_lockdown(settings, &order, &changes);

    self.announce_result(settings, &order, &changes).await
}
```

- **Keep the order of side effects visible** in the function that coordinates them. Don't hide a write inside something called `check_…`.
- **Don't wrap one call in a function** that adds no rule or meaning.
- **About four parameters at most**, not counting `self`. Take a struct when there are more, or when two next to each other have the same type and could be swapped.
- **No bare `true` or `false` at a call** where nobody can tell what it means. Use an enum or a named field.
- **Borrow what you only read:** `&str`, `&[T]`, `Option<&T>`. Take ownership when you keep it.
- **Closures stay small.** One that's longer than about ten lines, or used from several places, is a function.

## 7. Files

AGENTS.md says which file something belongs in. Inside a file, this is the order:

1. `//!`, one or two sentences on what the feature does.
2. Imports.
3. Constants.
4. Types, each followed by its own `impl`.
5. The logic: the function others call first, then the helpers it uses.
6. Jobs and Discord messages.
7. `mod queries`.

In a file with several parts, start each part with a plain comment that says what it's about, and keep this order within the part:

```rust
// Unlocks channels and ends lockdowns on time.
```

Split `impl App` by part, so each block covers one topic. A function that doesn't need `App` stays outside it: it's easier to test and says less about what it might touch.

Queries stay in `mod queries`, take a connection, and do nothing but read or write. Decisions stay out of them.

### Imports

Three groups with a blank line between them: the standard library, other crates, then `crate` and `super`. Write one `use` per crate and nest inside it. Import types and macros by name, and call functions from another feature through their module when the name alone is vague: `queries::store`, not `store`.

`use super::*` is for `mod queries` and tests. Generated tables and Diesel's prelude may use `*` too.

## 8. Types and visibility

- **Everything is private until something needs it.** Rust has no `private` keyword, so leaving out `pub` is how we write it. Use `pub(super)` or `pub(crate)` when that's as far as it should go.
- **Make wrong states impossible.** An enum beats two booleans that can't both be true. `Option` beats an empty string or `-1` that means none.
- **Use the domain's types:** `GuildId` and `UserId` rather than `u64`, `Timestamp` rather than `i64`.
- **Derive what's used.** `Debug` on most things, but never where it could print a token.
- **Convert numbers safely:** `i64::from` and `try_from` rather than `as`, which cuts values off silently. Use `as` only where it can't, or where that's the point.
- **Build a struct with its fields by name.** Use `..Type::new(…)` or `..Type::BASE` for the usual rest. Add a builder only for a library that wants one.
- **Write a trait or a generic** once two real types need it.
- **Write a macro last**, when neither a function nor a generic can do it.

## 9. Errors

- **`?` passes a failure on.** Use the type that layer already has: `Failure` in the core and the media service, and a `String` that says what went wrong in the relay and when checking settings.
- **What a user did wrong isn't a failure.** It's a reply, returned as `Ok(reply)`.
- **Never `unwrap`** what can fail while running. Use `expect` only for what the code itself guarantees, with `#[expect(clippy::expect_used, reason = "…")]`.
- **Ignore a failure only on purpose**, and say why:

```rust
// Someone else may have deleted it already, which is fine too.
let _ = self.discord.delete_message(channel_id, message_id).await;
```

- **Report a failure once**, where it's handled. `operation` is a sentence that says what Repaint was doing: `"Could not lock the channel."`
- **Silence a lint with `#[expect]` and a reason**, never `#[allow]`.
- **Keep message content, tokens and webhook URLs out of errors**, since they end up in logs.

## 10. Async

- Await one after another when order matters, and `tokio::join!` or `try_join!` when it doesn't. Don't change one into the other while cleaning up.
- Never hold a `Mutex` guard across an `await`. Take what you need in a small block.
- Let go of a database connection before calling Discord. There are few of them, and Discord can be slow.
- In the core, work for a server that nobody waits for goes through `in_background`, which reports its failures. Keep `tokio::spawn` for what runs as long as the program or a connection does.
- Anything that waits on someone else has a timeout, and anything that grows has a limit.

## 11. Comments

Document what a reader can't get from the signature.

- **Types, constants, and functions used in other files get a `///`**, unless the name says everything, as `Note::id` does. Private functions get one when they decide something.
- **Start with what it does:** "Checks", "Gets", "Puts back". Write full sentences with plain words.
- **Use sections only when they add something:** `# Arguments` for a parameter that isn't obvious, `# Returns` when the meaning isn't clear, `# Errors` for functions in `crates` that other programs call.
- **Inside a function, explain why:** an order that matters, a limit from outside, a failure that's fine.
- **Don't repeat the code.** Delete `// Get the channel` above `get_channel`.
- **Fix the comment with the code.** A wrong one is worse than none.

```rust
// Read as real, a hidden channel's made-up overwrites would look unlocked, and what to put back
// would be forgotten.
if channel.is_hidden() {
```

## 12. Tests

- The core's tests are in `src/tests`, one file per feature. A crate's small ones sit in a `mod tests` at the end of the file.
- A test's name is a sentence about what should be true: `one_busy_server_leaves_connections_to_others`.
- Each test sets up, acts and checks, with blank lines between. Test one behavior, and what happens rather than how.
- `unwrap` is fine in tests.

## 13. Before you finish

```sh
cargo fmt
cargo clippy --all-targets -- -D warnings
cargo test -p <the crate you changed>
```

Then read the change once as someone who wasn't there:

- Can you tell the steps of each function apart at a glance?
- Does each name still fit what the value is?
- Could a guard make something shallower?
- Is anything there that nobody asked for?
- When only cleaning up: are the limits, permission checks, error handling, wording and order of side effects the same as before?
