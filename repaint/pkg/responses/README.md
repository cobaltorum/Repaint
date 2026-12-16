<div align="center">
	<a href="../../../README.md"><img src="../../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>@repaint/responses</h1>
	<p>
		Part of <a href="../../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Typed response definitions, template compilation, runtime rendering, and variable metadata shared
by the bot and configuration applications. Rendering constructs Discord response bodies; it does
not send messages or open a Discord connection.

## Usage

Declare `"@repaint/responses": "workspace:*"` in a consuming workspace's dependencies. Compile a
template when configuration changes, then reuse the compiled response for each invocation:

```ts
import { compileResponse, renderCompiledResponse } from "@repaint/responses";

const compiled = compileResponse(
	"normal",
	{ name: { type: "string", description: "The display name.", example: "Eddy" } },
	{ content: "Hello, ${name}!", allowed_mentions: { parse: [] } }
);

const result = renderCompiledResponse(compiled, guildId, "example.greeting", { name: "Eddy" });
if (result.status === "ready") {
	await sendResponse(result.body);
}
```

Handle all render outcomes: `ready` contains a response body, `skipped` represents intentional
non-delivery, and `invalid` reports an unusable rendered body. Compilation can throw
`ResponseTemplateCompilationError`. Missing or mistyped runtime variables can throw a `TypeError`.

In bot handlers, prefer the supplied configuration snapshot's `config.render(...)` API. It selects
the configured response and provides typed variable contracts without reloading configuration.

## Conditions

Text and structural `$if` blocks share the same condition engine. Bare names reference declared
variables; quoted strings, numbers, `true`, `false`, and `null` are literal values.

```text
{{#if target_id == executor_id}}
This is your infraction.
{{else}}
Moderator: ${moderator_mention}
{{/if}}
```

The variable names available depend on the response and collection-item scope. For example,
use `item.target_id` inside an infraction-list collection when its metadata declares that field.
Conditions affect presentation; authorization belongs in backend permission checks.

| Text                | JSON operator | Meaning               |
| ------------------- | ------------- | --------------------- |
| `a == b`            | `eq`          | Equal                 |
| `a != b`            | `ne`          | Not equal             |
| `a < b`             | `lt`          | Less than             |
| `a <= b`            | `lte`         | Less than or equal    |
| `a > b`             | `gt`          | Greater than          |
| `a >= b`            | `gte`         | Greater than or equal |
| `contains(a, b)`    | `contains`    | Text contains text    |
| `starts_with(a, b)` | `starts_with` | Text starts with text |
| `ends_with(a, b)`   | `ends_with`   | Text ends with text   |

Combine conditions with `&&` (all), `||` (any), `!` (not), and parentheses. Comparisons bind
before logical combinations, and `&&` binds before `||`. Use parentheses when negating a
comparison: `!(target_id == executor_id)`. Text checks are case-sensitive.

Structural conditions accept the same expression strings:

```json
{
	"$if": "target_id != executor_id",
	"$then": { "name": "Moderator", "value": "${moderator_mention}" }
}
```

Or use structured comparisons and `all`, `any`, and `not`. Operand strings are literal text;
use `{ "$var": "name" }` to reference a variable:

```json
{
	"$if": {
		"all": [
			{
				"left": { "$var": "target_id" },
				"operator": "ne",
				"right": { "$var": "executor_id" }
			},
			{ "not": { "left": { "$var": "moderator_mention" }, "operator": "eq", "right": "" } }
		]
	},
	"$then": { "name": "Moderator", "value": "${moderator_mention}" }
}
```

Existing `{{#if name}}` and `{ "$if": "name", "$then": ... }` checks still work: blank text,
zero, `false`, and `null` select the false branch. `$else` is optional; absent false branches
omit structural values or produce no text.

Equality requires matching primitive types, except comparisons with `null`. Numeric ordering
requires numeric operands; IDs remain strings. Nullable numeric/text variables fail ordering
and text checks when null. There is no implicit conversion, regex execution, or JavaScript
execution. Unknown variables and incompatible comparisons fail compilation.

Each condition is limited to 2,048 characters per expression or string literal, 128 compiled
operations, and 16 nested condition levels. Inline templates permit up to 32 nested `if` blocks; template values are limited to 64 nested levels.
Structured logical arrays must be non-empty. Conditions are parsed once when compiling and
short-circuit when rendering. The editor accepts expressions in its Condition inputs; structured
condition objects remain editable in Raw.

## Contents

- `responses/Compiler.ts`: template compilation, rendering, and body validation.
- `responses/Define.ts`: `defineResponses`, preserving literal keys and variable types.
- `responses/Definitions.ts`: built-in registry and default-template lookup helpers.
- `responses/Schema.ts` and `responses/Types.ts`: template validation and public contracts.
- `definitions/`: built-in response templates grouped by feature.
- `responses/variables/`: variable metadata, examples, and value construction helpers.

Add new built-in definitions to the registry as well as their feature module. Keep variable
metadata and runtime values consistent. Delivery and permission decisions remain in the caller.

## Build and checks

```sh
bun run compile --filter=@repaint/responses
bun run --cwd repaint/pkg/responses typecheck
bun run --cwd repaint/pkg/responses lint
```

Compilation builds dependencies first through Turbo and emits ESM and CommonJS bundles, followed
by a separate declaration pass. Preserve that declaration pass when changing the build script.
