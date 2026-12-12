# Code Style

Use this guide when writing, editing, or reviewing TypeScript in this codebase, by hand or with an agent. Prettier handles layout and oxlint enforces what it can (section 19); this guide covers the rest. It explains how to name things, arrange code, split expressions and functions, document contracts, and keep implementations readable.

Follow the task's requirements and the target package's configuration. Let the formatter handle mechanical layout. Use this guide for decisions tooling cannot make, such as whether a name explains its purpose or whether a function needs a helper.

Keep changes within the requested scope. Preserve public contracts and established conventions in the area you are editing. Apply these rules to new and changed code without reformatting or renaming unrelated code.

Examples illustrate individual conventions. Domain types and helper functions stand for the corresponding APIs in the target package; the snippets are not complete modules to copy without adapting their contracts.

## 1. General approach

Write code that a reader can follow from top to bottom. Name important values, validate inputs before using them, and keep the main operation visible. Prefer direct operations and concrete domain names over extra layers of indirection.

A typical operation reads inputs, checks requirements, performs the action, and constructs its result:

```ts
async function warnMember(data: WarnMemberOptions): Promise<CommandResponse> {
	const { guildId, targetId, executorId, reason } = data;
	const config = await getGuildConfig(guildId);

	if (!config) {
		return { content: "This server has no configuration.", temporary: true };
	}

	const validationResult = validateReason(reason, config);
	if (!validationResult.success) {
		return { content: validationResult.message, temporary: true };
	}

	const infraction = await storeInfraction({ guildId, targetId, executorId, reason });

	return { content: `Created warning #${infraction.id}.`, temporary: true };
}
```

## 2. Indentation, punctuation, and spacing

Use tabs for indentation. The root formatter uses `useTabs: true`, `tabWidth: 5`, and `printWidth: 100`. A tab remains a tab character; do not replace it with five spaces. Use spaces within expressions rather than adding tabs to align columns.

Use double quotes for ordinary strings, semicolons for statements, and no trailing commas. Use LF line endings and finish files with a newline.

```ts
const guildId = "123456789012345678";
const memberIds = [targetId, executorId];
const options = { guildId, memberIds };

await storeOptions(options);
```

Put spaces inside object braces, around operators, and after commas. Keep array brackets and parentheses unpadded. Quote object keys only when their spelling requires it.

```ts
const options = { temporary: true, "retry-after": 1000 };
const firstMember = members[0];
const expiresAt = Date.now() + duration;
const isExpired = expiresAt <= Date.now();
```

Place opening braces on the same line as the declaration or condition. Keep `else`, `catch`, and `finally` attached to the preceding closing brace.

```ts
try {
	await saveConfig(config);
} catch (error) {
	reportError(error);
	throw error;
} finally {
	clearPendingSave(guildId);
}
```

Do not manually align assignments or properties into columns. Let the formatter apply spacing consistently.

## 3. Blank lines and logical groups

Use blank lines to separate steps in an operation. Keep declarations that serve the same step together. Usually one blank line is enough; do not insert a blank line after every statement.

```ts
const rawDuration = interaction.options.getString("duration");
const rawReason = interaction.options.getString("reason");
const target = interaction.options.getUser("target", true);

const duration = rawDuration ? parseDuration(rawDuration) : null;
const reason = rawReason ?? DEFAULT_INFRACTION_REASON;

const validationResult = validateAction({ target, duration, reason });
if (!validationResult.success) {
	return { content: validationResult.message, temporary: true };
}

await applyAction({ target, duration, reason });
```

Keep an initial guard close to the value it checks. Separate a completed validation block from the operation that follows it. Separate class methods and top-level declarations with a blank line. Do not pad the inside of blocks with empty lines.

## 4. Line wrapping and expression splitting

Treat the formatter's line width as a wrapping target. It may keep strings or other expressions longer than that target. Do not split a URL, message, or regular expression solely to force every line below 100 characters.

Keep short calls and expressions on one line. When a call wraps, put arguments on separate lines and retain the closing parenthesis at the call's indentation level:

```ts
const config = getGuildConfig(guildId);

const notification = formatInfractionNotification(
	infraction,
	target,
	executor,
	config.notifications
);
```

Let the formatter choose the final wrapping. Improve a difficult expression by naming its parts rather than fighting the formatter with manual line breaks.

```ts
const executorHasPermission = config.hasPermission(executor, Permission.ManageInfractions);
const targetIsManageable = target.roles.highest.position < executor.roles.highest.position;

if (!executorHasPermission || !targetIsManageable) {
	return { content: "You cannot moderate this member.", temporary: true };
}
```

Extract a condition when its name explains a domain rule or when you reuse it. Leave a simple check such as `if (!config) return;` inline.

Use a ternary for a short choice between values. Two levels of nesting are fine; three or more read as a puzzle, so use `if` or `switch`. Use `if` or `switch` when branches perform work, need several statements, or require nested choices.

```ts
const title = isResolved ? "Report Resolved" : "Report Pending";

let expiresAt: Date | null = null;

if (duration !== null) {
	expiresAt = new Date(Date.now() + duration);
} else if (defaultDuration !== null) {
	expiresAt = new Date(Date.now() + defaultDuration);
}
```

## 5. Objects, arrays, and fluent chains

Keep small objects inline when their purpose stays clear. Expand objects with several fields, nested structures, or values that need comments. Place related properties together and use a stable order that reflects the operation.

```ts
const lookup = { guildId, targetId };

const infraction = await storeInfraction({
	guild_id: guildId,
	target_id: targetId,
	executor_id: executorId,
	action: InfractionAction.Warn,
	reason,
	expires_at: expiresAt
});
```

Use property shorthand when the property and variable names match. Use an explicit mapping when a persistence or API field has a different spelling. Preserve the contract's field names.

Keep simple arrays compact. Put structured array entries on separate lines so readers can distinguish each entry:

```ts
const allowedActions = [InfractionAction.Warn, InfractionAction.Mute];

const fields = [
	{ name: "Target", value: targetId, inline: true },
	{ name: "Executor", value: executorId, inline: true },
	{ name: "Reason", value: reason }
];
```

For a long builder chain, start the chain on the construction line and put subsequent calls on their own lines. Indent nested objects relative to the method call.

```ts
const embed = new EmbedBuilder()
	.setTitle("Infraction Created")
	.setColor(DEFAULT_EMBED_COLOR)
	.setAuthor({
		name: target.displayName,
		iconURL: target.displayAvatarURL()
	})
	.setDescription(reason);
```

Do not introduce a variable for each builder call. Extract a nested object or helper when it has a useful name, appears more than once, or makes the chain easier to understand.

## 6. Naming

Use domain names that reveal what a value represents or what an operation does.

| Kind                                  | Convention                                               | Examples                                                |
| ------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------- |
| Variables and parameters              | camelCase                                                | `guildId`, `rawDuration`, `formattedReason`             |
| Functions and methods                 | camelCase, usually a verb phrase                         | `parseDuration`, `cacheGuildConfigs`, `storeInfraction` |
| Classes, interfaces, and type aliases | PascalCase                                               | `ConfigManager`, `CommandResponse`, `GuildConfig`       |
| Enums and members                     | PascalCase                                               | `InfractionAction.Warn`                                 |
| Fixed module-level constants          | UPPER_SNAKE_CASE, or PascalCase where the module uses it | `MAX_MUTE_DURATION`, `MaximumCachedGuilds`              |
| Private class implementation members  | `_camelCase` where established                           | `_parseMessage`, `_guildConfigs`                        |
| Required but unused parameters        | Leading underscore                                       | `_interaction`                                          |
| Configuration and persistence fields  | Preserve the schema                                      | `guild_id`, `expires_at`                                |

Use boolean names such as `isGuarded`, `hasPermission`, `canManageMember`, and `shouldNotify`. A boolean name should make sense in a condition.

Distinguish stages of a value's processing:

```ts
const rawDuration = interaction.options.getString("duration", true);
const duration = parseDuration(rawDuration);
const formattedDuration = humanizeDuration(duration);
```

Use `get` for retrieval, `parse` for interpretation, `validate` for checking requirements, `format` for presentation, `build` for construction, and `store` or `save` for persistence when those verbs fit the operation. Keep related methods consistent with each other.

Avoid vague names such as `data2`, `temp`, `doStuff`, and `processData`. Names such as `data` or `options` are useful when the containing function already establishes their meaning.

Use descriptive callback parameters when several domain objects appear in the same expression:

```ts
const expiringInfractions = infractions.filter(infraction => infraction.expiresAt !== null);
const targetIds = expiringInfractions.map(infraction => infraction.targetId);
```

Use `Id` for identifier suffixes, as in `guildId` and `targetId`. Preserve existing public names and the local treatment of acronyms when editing an established API.

## 7. Files and module organization

Use PascalCase filenames for source modules, including utilities: `ConfigManager.ts`, `Warn.ts`, `MessageCreate.ts`, `EventLogging.ts`, and `Runtime.ts`. The exception is `index.ts`, which stays lowercase. Keep conventional tool filenames such as `package.json` and `tsconfig.json` unchanged. Update imports and documentation when renaming a module.

Keep a module centered on one responsibility. A typical layout contains imports, supporting constants or types, the main export, and implementation helpers. Place types before their first use when they help explain the module; keeping a small options interface after the main class is also appropriate when the directory uses that layout.

```ts
import { Snowflake } from "discord-api-types/v10";

const MAX_RESULTS = 25;

interface SearchOptions {
	/** The ID of the guild */
	guildId: Snowflake;
	/** The ID of the target user */
	targetId?: Snowflake;
}

export async function searchInfractions(options: SearchOptions): Promise<Infraction[]> {
	return queryInfractions({ ...options, limit: MAX_RESULTS });
}
```

Keep a helper local until another module needs it or the existing architecture gives it a clear home. Place shared formatting in an appropriate utility module and shared domain operations in their existing owner. Avoid expanding a catch-all utility file with unrelated responsibilities.

`Runtime.ts` holds the process-wide clients: Discord, the database, Redis and the logger. Import them from there, and never import `index.ts`, which starts the bot. A feature's manager may build and own the instances only it uses, such as `MessageManager` opening its `MessageStore`; don't move those into Runtime.

Keep a feature in one file: its manager, types, constants, queries, Discord messages and dashboard handlers together in `src/lib/<Feature>.ts`. Don't create layer folders (`shared/`, `managers/`, `utils/`) or standalone `Types.ts` and `Constants.ts` files. A feature becomes a folder only past roughly 1,200 lines, split at a seam you can name. Two rules keep startup free of import cycles: a base class lives apart from the manager that loads its subclasses, and anything `lib/config` imports must not import dashboard handlers.

Keep actual command, component, and event implementations in `src/commands`, `src/components`, and `src/events`. Group their framework base classes, parsing helpers, and dispatch managers under `src/lib/handlers/commands`, `src/lib/handlers/components`, and `src/lib/handlers/events`. Do not move the implementations when reorganizing the framework.

## 8. Imports and exports

Use ESM syntax. In the bot, cross-directory imports use its aliases (`@lib/...`, `@config/...`, `@handlers/...`, `@root/...`), never `../`; a relative import only reaches a sibling in the same folder. Packages under `repaint/pkg` have no aliases and use relative imports. Respect package boundaries: import another workspace package through its supported exports.

Put named and namespace imports first, and default imports last. Within each category, put external dependencies before internal modules, with a blank line between the groups. The order is external named imports, internal named imports, external default imports, then internal default imports. Omit empty groups. Keep types and runtime values together rather than creating type-only groups. A declaration containing both a default and named imports belongs in the default-import group; keep imports from the same module combined.

```ts
import { EmbedBuilder } from "@discordjs/builders";
import { Snowflake } from "discord-api-types/v10";

import { formatReason } from "@lib/utils/Infractions.js";
import { CommandResponse } from "./Types.js";

import pino, { Logger } from "pino";

import ConfigManager from "@config/ConfigManager.js";
```

Use the suffix required by the target package's module resolution. NodeNext source files use `.js` suffixes for imports that resolve to emitted JavaScript. Follow bundler-specific conventions in packages that use bundler resolution.

Use ordinary imports for both types and runtime values by default. Combine imports from the same module rather than creating separate type-only declarations. With `verbatimModuleSyntax` disabled, TypeScript removes imports used only as types:

```ts
import { createConfig, ConfigOptions } from "./Config.js";
```

The bot compiles with `verbatimModuleSyntax` off, so it never writes `import type` or inline `type` specifiers. The packages, the dashboard and the other apps turn it on, so imports used only as types need a `type` specifier there, keeping the same source-based grouping. Do not change compiler settings as part of an import cleanup.

Use named exports for reusable functions, types, enums, and constants. Use a default export for a module's principal class or handler when that matches the surrounding architecture. Preserve existing export shapes and avoid adding barrels solely to shorten an import.

## 9. Functions, parameters, and return types

Use named function declarations for reusable module-level operations. Use arrow functions for callbacks and small local transformations. Give named functions and methods explicit parameter and return types. Let simple callbacks infer their types, and let a helper that only builds a query or a response-variable record infer its result, where writing the type out would bury the function.

```ts
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return count === 1 ? singular : plural;
}

const memberIds = members.map(member => member.id);
```

Omit parentheses around a single untyped arrow parameter. Include them for typed parameters, multiple parameters, and an empty parameter list:

```ts
const names = members.map(member => member.displayName);
const formatId = (id: string): string => `#${id}`;
const compare = (left: number, right: number): number => left - right;
```

Use positional parameters for a few obvious inputs. Use an options object when callers need to distinguish several IDs, optional settings, or values of the same type.

```ts
interface StoreInfractionOptions {
	guildId: string;
	targetId: string;
	executorId: string;
	reason: string;
}

await storeInfraction({ guildId, targetId, executorId, reason });
```

Keep an object type inline when it is short and specific to one function. Name it when it grows, needs field documentation, or appears in several signatures.

Use `Promise<T>` for async results and `void` or `Promise<void>` for operations with no useful result. Avoid a boolean parameter whose purpose is unclear at the call site; use a named option when the existing API allows that choice.

## 10. Splitting functions and responsibilities

Split a function when it contains a distinct operation that needs its own explanation, repeats substantial logic, or mixes several responsibilities. Use a name that explains the extracted step.

```ts
async function handleMessage(message: Message): Promise<void> {
	const config = getGuildConfig(message.guildId);
	if (!config || message.author.bot) return;

	await publishAnnouncement(message, config);
	await handleMediaChannel(message, config);
	await createRoleRequest(message, config);
}
```

Keep validation near the action it protects. Keep ordering and side effects visible in the coordinating function. Extract helpers around meaningful operations such as `validateTarget` or `buildNotification`, rather than around arbitrary groups of lines.

A function's length alone does not determine whether it needs splitting. A constructor containing command metadata or a schema containing related fields may be long and still readable. Avoid extracting one-line wrappers that only rename another function without adding a contract or policy.

## 11. Guards, branches, and loops

Return early for missing data, unsupported cases, and failed requirements. This keeps the main operation at a shallow indentation level.

```ts
if (!message.guildId) return;
if (message.author.bot || message.webhookId !== null) return;

const config = getGuildConfig(message.guildId);
if (!config) return;

await processMessage(message, config);
```

A short guard with a single `return` or `continue` may stay on one line. A single statement may skip braces even when it wraps onto several lines; use braces when a body has several statements. Keep branches in the same `if`/`else` statement consistent.

Use strict equality. Prefer positive condition names and avoid negated boolean names that produce conditions such as `!isNotAllowed`.

Use `for...of` for sequential side effects, awaited work, and loops with early `continue` or `break`. Use `map` to transform values, `filter` to select values, and `find` to locate one value. Do not use `map` only for side effects or an async `forEach` when completion matters.

```ts
for (const request of requests) {
	if (request.resolvedAt !== null) continue;

	await resolveRequest(request);
}
```

Use `switch` for several discrete cases when it makes the supported cases easier to scan. Return or break in each case unless the code deliberately handles several cases with a shared body.

## 12. Local values, defaults, and units

Use `const` unless the binding changes. Use `let` for state that needs reassignment. Infer obvious local types, but annotate empty collections or mutable values when inference would hide or restrict their intended shape.

```ts
const guildId = interaction.guildId;
const pendingTasks: Promise<void>[] = [];
let expiresAt: Date | null = null;
```

Use `??` when only `null` and `undefined` should trigger a fallback. Use `||` when all falsy values should trigger it. Choose based on the meaning of zero, an empty string, and `false`.

```ts
const limit = options.limit ?? DEFAULT_RESULT_LIMIT;
const displayName = nickname || username;
const shouldNotify = options.notify ?? true;
```

Use named constants for repeated limits, durations, and defaults. Ordinary local `const` bindings stay camelCase. Do not capitalize every binding just because it uses `const`.

```ts
const SECONDS_IN_DAY = 24 * 60 * 60;
const MAX_MUTE_DURATION = 28 * SECONDS_IN_DAY * 1000;

const durationSeconds = Math.floor(durationMs / 1000);
```

Make units clear in names or JSDoc, especially at API and persistence boundaries. Check each contract before converting values; storage fields and external APIs may use different units.

## 13. Types and validation

Keep strict checking enabled. Use domain and library types where they communicate real guarantees. Preserve existing result types, cached interaction types, database argument types, and schema-derived types.

Use `type` for unions, intersections, mapped types, and derived types. Use `interface` for object contracts where it suits the module. Keep related types consistent without converting unrelated declarations.

```ts
interface InfractionSummary {
	id: string;
	reason: string;
	expiresAt: Date | null;
}

type ValidationResult =
	{ success: true; data: InfractionSummary } | { success: false; message: string };
```

Model success and failure so checking the discriminant narrows the result. Use the existing discriminant, whether it is `success`, `ok`, or another established field.

```ts
const result = validateInfraction(input);
if (!result.success) {
	return { content: result.message, temporary: true };
}

await saveInfraction(result.data);
```

Use `unknown` for input whose shape has not been established. Narrow it with runtime checks or the existing validation schema. A type assertion does not validate external data.

```ts
function getErrorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}
```

Derive types from schemas when the module already uses schema validation:

```ts
const guildConfigSchema = z.object({
	log_channel_id: z.string(),
	default_reason: z.string().default("No reason provided")
});

type GuildConfigData = z.infer<typeof guildConfigSchema>;
```

Use assertions only when a contract establishes a fact the compiler cannot express. Prefer narrowing over non-null assertions for values that can be absent. Avoid `any`, `as never`, double assertions through `unknown` (`as unknown as T`), and compiler suppressions as ways to make a mismatch disappear.

Preserve the meaning of optional properties and nullable properties. An optional `reason?: string` permits absence; `expiresAt: Date | null` requires the field and explicitly represents no expiry.

## 14. Classes and handlers

Follow the architecture of the target package. In class-based handler modules, keep the constructor focused on metadata and initialization. Keep `execute` focused on coordinating the operation, and place reusable behavior in its existing manager or utility.

Use `readonly` for fields that do not change after construction. Write `public`, `private` or `protected` on every class member, including constructors, getters and static members; lint enforces it.

```ts
export default class GuildConfig {
	public constructor(
		public readonly guildId: string,
		public readonly data: GuildConfigData
	) {}

	public getLogChannelId(): string {
		return this.data.log_channel_id;
	}
}
```

Name private implementation methods with a leading underscore where the surrounding class uses that convention. Place the main entry point before the helpers it coordinates, and keep helpers near related methods.

```ts
public async execute(message: Message): Promise<void> {
	const parsedMessage = await MessageCreate._parseMessage(message);
	if (!parsedMessage) return;

	await MessageCreate._publishAnnouncement(parsedMessage);
}
```

Do not write `override` modifiers. Keep `noImplicitOverride` disabled so derived methods can use ordinary declarations. Use static members for operations owned by an established static manager; use instance methods for behavior tied to instance state. Choose functions or plain objects when they fit the existing module. Do not introduce a class solely to hold a single function.

## 15. JSDoc and explanatory comments

Write JSDoc for reusable helpers, public contracts, non-obvious configuration fields, and substantial behavior that callers need to understand. Document inputs, outcomes, side effects, defaults, and failure conditions where they matter.

Start with a concrete sentence describing the operation. Separate the summary from tags with a blank line. Attach the block directly to the declaration in new code.

```ts
/**
 * Converts a duration from milliseconds to whole seconds.
 *
 * @param durationMs A finite, non-negative duration in milliseconds.
 * @returns The duration in seconds, rounded down.
 * @throws RangeError If the duration is negative or non-finite.
 */
export function toDurationSeconds(durationMs: number): number {
	if (!Number.isFinite(durationMs) || durationMs < 0) {
		throw new RangeError("Duration must be finite and non-negative.");
	}

	return Math.floor(durationMs / 1000);
}
```

Describe parameters using `@param name Description`. No JSDoc tag uses a hyphen before its description: write `@throws RangeError If…`, not `@throws RangeError - If…`, and apply the same rule to `@default`, `@template`, and every other tag. Use TypeScript annotations for types; avoid duplicating them in `{Type}` tags. Use `@returns` to describe meaning and sentinel values rather than repeating the return type. Omit it for an ordinary `void` operation unless an explanation is useful.

Use `@throws` only for actual thrown failures or rejected operations whose failure contract matters. Explain a returned validation failure through the result contract. Use `@default`, `@template`, and `{@link ...}` when they help readers understand a field, generic, or related API.

```ts
interface NotificationOptions {
	/**
	 * Whether to notify the target after storing the infraction.
	 * @default true
	 */
	notifyTarget?: boolean;
}
```

The codebase uses TSDoc's `@remarks`, `@typeParam` and `@defaultValue` alongside `@default` and `@template`. Don't open files with `/* ... */` header blocks; a module's main export carries its JSDoc.

Use inline comments for intent, constraints, ordering requirements, and tolerated failures. Start prose comments with a capital letter. Avoid comments that only repeat the next statement.

```ts
// Another moderator may have already deleted the message; either outcome resolves the report.
await reportMessage.delete().catch(() => null);
```

Keep documentation aligned with behavior when editing a function. Do not leave references to removed options, old units, or a previous result shape. Use section comments sparingly in long schema or constants modules; ordinary blank lines and function names should provide most of the structure.

## 16. Async work and error handling

Use `async`/`await` when operations depend on each other or when the function handles their results. Return an existing promise directly when the function only forwards it.

```ts
function getInfraction(id: string): Promise<Infraction | null> {
	return database.findInfraction(id);
}
```

Await inside a `try` block when its `catch` must handle a rejection. Returning the promise without awaiting it would leave that rejection outside the catch.

```ts
async function saveConfig(config: GuildConfigData): Promise<void> {
	try {
		await writeConfig(config);
	} catch (error) {
		reportError(error);
		throw error;
	}
}
```

Use `Promise.all` for independent operations when the caller needs all of them to complete. Preserve sequential awaits when ordering matters. Do not turn a sequential process into concurrent work as a formatting change.

```ts
const [target, executor] = await Promise.all([fetchUser(targetId), fetchUser(executorId)]);
```

Use `.catch(() => null)` only for a failure the operation explicitly tolerates, such as an optional lookup. Handle the resulting `null`. Avoid swallowing unexpected failures or treating every failed database write as a missing record.

Leave work unawaited only when the established helper owns rejection handling and the caller does not need completion. Use the existing logger and error-reporting path for operational failures. Do not add an empty catch block or a catch that merely rethrows the same error.

Represent expected user errors using the handler's existing response or result contract. Keep response delivery and error reporting in the layers that already own them.

## 17. Strings and responses

Use template literals when interpolating values. Keep short static messages in double quotes. Give complex message fragments meaningful names before building the final response.

```ts
const formattedReason = formatReason(infraction.reason);
const infractionReference = `#${infraction.id}`;

return {
	content: `Warned ${targetMention} (${infractionReference}). ${formattedReason}`,
	temporary: true
};
```

Reuse established message helpers, response keys, and formatting utilities. Preserve the existing handling of mentions, ephemeral replies, and temporary responses. Extract repeated message construction when it represents shared behavior; keep a one-off short response close to the branch that returns it.

## 18. Reviewing an edit

Before finishing, check that names describe the operation, blank lines separate useful steps, guards keep nesting shallow, and helper boundaries correspond to real responsibilities. Check types and JSDoc against the actual behavior.

Run the target package's existing formatter check, lint, and typecheck as appropriate for the change. Only add tests when the task asks for them. Prefer existing package commands over adding standalone helper scripts. Use the existing toolchain rather than adding a formatter or test framework to enforce this guide.

Review the diff for unrelated edits, accidental public contract changes, and formatting churn. Keep the final change understandable to a reader who has not seen the task conversation.

## 19. What the linter enforces

`.oxlintrc.json` turns the mechanical parts of this guide into errors, so `bun run lint` catches them:

- Strict equality (`== null` is allowed for null-or-undefined checks), `const` for bindings that don't change, and no `else` after a `return`.
- Module-level functions as `function` declarations, arrows for callbacks, and `for...of` over index loops.
- Shorthand properties, template literals over string concatenation, and no redundant renames.
- `public`, `private` or `protected` on every class member.
- One combined import per module, imports at the top, and `node:` for built-ins.
- Nesting no deeper than five blocks.
- Valid JSDoc tags.
- In the bot: no `import type`, no `../` imports, and PascalCase filenames.

The rest of the guide is judgement. Lint doesn't check it, so review for it.
