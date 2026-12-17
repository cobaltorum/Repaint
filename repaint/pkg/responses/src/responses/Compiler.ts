import type { Snowflake } from "@discordjs/core";

import {
	ACTION_SELECT_PREFIX,
	encodeActionButton,
	encodeActionOption,
	getResponseAction,
	type ResponseActionDefinition
} from "./Actions.js";
import { inspectMessageComponents } from "./Components.js";
import { ResponseTemplateCompilationError } from "./Errors.js";
import type {
	ResponseBody,
	ResponseDiagnostic,
	ResponseFormat,
	ResponseInvalidResult,
	ResponseReadyResult,
	ResponseRenderResult,
	ResponseTemplate,
	ResponseTemplateValue,
	ResponseTextResult,
	ResponseType,
	ResponseVariableDefinition,
	ResponseVariableDefinitions
} from "./Types.js";

import ResponseConditions, { type CompiledCondition } from "./Conditions.js";

export { ResponseTemplateCompilationError } from "./Errors.js";

/** An immutable response render plan. */
export interface CompiledResponse {
	/** Whether delivery is enabled for this response. */
	readonly enabled: boolean;

	/** The semantic outcome represented by the response. */
	readonly type: ResponseType;

	/** Whether the response renders to a message or to the text of a file. */
	readonly format: ResponseFormat;

	/** The names of the render variables in numeric-slot order. */
	readonly variableNames: readonly string[];

	/** The definitions of the render variables in numeric-slot order. */
	readonly variableDefinitions: readonly ResponseVariableDefinition[];

	/** Compact runtime validators in numeric-slot order. */
	readonly variableChecks: readonly number[];

	/**
	 * Collection property validators in numeric-slot order, prepared once per plan.
	 */
	readonly collectionChecks: readonly (CollectionVariableCheck | undefined)[];

	/** The compiled root template node. */
	readonly root: CompiledResponseRoot;

	/** A pre-rendered result for a response without runtime variables. */
	readonly staticResult?: CompiledStaticResult;
}

/**
 * Parallel validation slots prepared once for every declared collection property.
 */
interface CollectionVariableCheck {
	/**
	 * The declared item properties, including those not referenced by the template.
	 */
	readonly names: readonly string[];

	/**
	 * Primitive type and nullable flags corresponding to each property name.
	 */
	readonly checks: readonly number[];

	/**
	 * Original property metadata consulted only when explaining invalid values.
	 */
	readonly definitions: ResponseVariableDefinitions;

	/** The checks for properties that are lists themselves, by property position. */
	readonly nested: readonly (CollectionVariableCheck | undefined)[];
}

/** Resolves template variable names to compact runtime slots during compilation. */
interface VariableIndexResolver {
	/** Whether variables are currently being resolved inside a collection item. */
	readonly hasLocalScope: boolean;

	/**
	 * How many loop-item slots the enclosing loops have handed out. Every loop in a nest numbers
	 * its item properties from this one count, so an inner item can sit beside the outer ones.
	 */
	readonly locals?: { count: number };

	/**
	 * Resolves or assigns the numeric slot for a declared variable.
	 *
	 * @param name The response variable name.
	 * @returns The assigned slot, or undefined when the variable is not declared.
	 */
	get(name: string): number | undefined;

	/**
	 * Gets the definition represented by a compiled variable index.
	 *
	 * @param index The root or local variable index.
	 * @returns The corresponding response-variable definition.
	 */
	getDefinition(index: number): ResponseVariableDefinition;
}

/** Root response fields compiled into direct property slots. */
interface CompiledResponseRoot {
	/** Compiled allowed-mention options. */
	readonly allowedMentions?: CompiledNode;

	/** Compiled message components. */
	readonly components?: CompiledNode;

	/** Compiled message content. */
	readonly content?: CompiledNode;

	/** Compiled embeds. */
	readonly embeds?: CompiledNode;

	/** Compiled message flags. */
	readonly flags?: CompiledNode;
}

/** A pre-rendered outcome for a response without variables. */
type CompiledStaticResult =
	| { readonly kind: StaticResultKind.Empty }
	| { readonly kind: StaticResultKind.Invalid; readonly issue: ResponseBodyIssue }
	| { readonly kind: StaticResultKind.Ready; readonly result: ResponseReadyResult };

/** Discriminators for pre-rendered response outcomes. */
const enum StaticResultKind {
	Ready,
	Empty,
	Invalid
}

/** Compact compiled-node discriminators. */
const enum NodeKind {
	Literal,
	String,
	Array,
	Object,
	Conditional,
	Loop
}

/** An immutable node in a compiled response template. */
type CompiledNode =
	| CompiledArrayNode
	| CompiledConditionalNode
	| CompiledLiteralNode
	| CompiledLoopNode
	| CompiledObjectNode
	| CompiledStringNode;

/** A compiled literal value. */
interface CompiledLiteralNode {
	/** The literal node discriminator. */
	readonly kind: NodeKind.Literal;

	/** The scalar value reused by every render. */
	readonly value: boolean | number | null | string;
}

/** A compiled template string. */
interface CompiledStringNode {
	/** The string node discriminator. */
	readonly kind: NodeKind.String;

	/** The parsed segments rendered without reparsing the source string. */
	readonly segments: readonly CompiledStringSegment[];
}

/** A compiled array value. */
interface CompiledArrayNode {
	/** The array node discriminator. */
	readonly kind: NodeKind.Array;

	/** The compiled array items. */
	readonly items: readonly CompiledNode[];
}

/** A compiled object value. */
interface CompiledObjectNode {
	/** The object node discriminator. */
	readonly kind: NodeKind.Object;

	/** Object property names in render order. */
	readonly keys: readonly string[];

	/** Compiled property values corresponding to {@link keys}. */
	readonly values: readonly CompiledNode[];

	/** Literal properties copied without visiting child nodes. */
	readonly base?: Readonly<Record<string, boolean | number | null | string>>;
}

/** A compiled structural conditional value. */
interface CompiledConditionalNode {
	/** The structural conditional node discriminator. */
	readonly kind: NodeKind.Conditional;

	/** The validated condition shared by structural and inline branches. */
	readonly condition: CompiledCondition;

	/** The node rendered for a truthy condition. */
	readonly truthy: CompiledNode;

	/** The node rendered for a false condition, or omission when absent. */
	readonly falsy?: CompiledNode;
}

/** A compiled loop over a collection response variable. */
interface CompiledLoopNode {
	/** The loop node discriminator. */
	readonly kind: NodeKind.Loop;

	/** The root slot containing the collection, or the enclosing item's slot for a nested list. */
	readonly variableIndex: number;

	/** Collection-item properties used by the loop template. */
	readonly itemNames: readonly string[];

	/** The loop-item slot each of {@link itemNames} is written to. */
	readonly itemSlots: readonly number[];

	/** The template rendered for every collection item. */
	readonly template: CompiledNode;

	/** Whether rendered values are joined into text or returned as an array. */
	readonly output: LoopOutput;

	/** Text inserted between string results. */
	readonly separator: string;
}

/** The runtime result shape produced by a compiled loop. */
const enum LoopOutput {
	Array,
	String
}

/** A segment in a compiled template string. */
type CompiledStringSegment =
	| CompiledStringConditionalSegment
	| CompiledStringLiteralSegment
	| CompiledStringVariableSegment;

/** Literal text in a compiled template string. */
interface CompiledStringLiteralSegment {
	/** The literal segment discriminator. */
	readonly kind: SegmentKind.Literal;

	/** The text copied into the rendered string. */
	readonly value: string;
}

/** An interpolated variable in a compiled template string. */
interface CompiledStringVariableSegment {
	/** The variable segment discriminator. */
	readonly kind: SegmentKind.Variable;

	/** The numeric slot containing the variable. */
	readonly variableIndex: number;

	/** The text transformations applied in declaration order. */
	readonly transforms?: readonly StringTransform[];

	/** The longest the value may be, from `truncate`, applied after the other transformations. */
	readonly limit?: number;
}

/** An inline conditional in a compiled template string. */
interface CompiledStringConditionalSegment {
	/** The inline conditional segment discriminator. */
	readonly kind: SegmentKind.Conditional;

	/** The validated condition shared by structural and inline branches. */
	readonly condition: CompiledCondition;

	/** The segments rendered for a truthy condition. */
	readonly truthy: readonly CompiledStringSegment[];

	/** The segments rendered for a false condition. */
	readonly falsy: readonly CompiledStringSegment[];
}

/** Compact string-segment discriminators. */
const enum SegmentKind {
	Literal,
	Variable,
	Conditional
}

/** Transformations supported by interpolated response variables. */
const enum StringTransform {
	/** Converts the interpolated value to lowercase. */
	Lower,

	/** Converts the interpolated value to uppercase. */
	Upper,

	/** Converts the first character of the interpolated value to uppercase. */
	Capitalize
}

/** A problem found in a rendered Discord message body. */
interface ResponseBodyIssue {
	/** A stable machine-readable issue identifier. */
	readonly code: string;

	/** A dashboard-facing explanation of the issue. */
	readonly message: string;

	/** The rendered body path containing the issue. */
	readonly path?: readonly (number | string)[];
}

/** Parser output for one nested inline conditional branch. */
interface ParsedStringBranch {
	/** The compiled segments in this branch. */
	readonly segments: readonly CompiledStringSegment[];

	/** The source offset after the branch terminator. */
	readonly offset: number;

	/** The token that terminated this branch. */
	readonly terminator: "else" | "end" | null;
}

/** A sentinel used to omit false structural conditions from their parent. */
const OmittedValue = Symbol("OmittedResponseTemplateValue");

/** Indicates that normalization removed every visible response field. */
const EmptyResponseBody = Symbol("EmptyResponseBody");

/** Shared slots for responses that declare no variables. */
const EmptyVariableSlots: readonly unknown[] = Object.freeze([]);

/** Shared disabled results keyed by semantic response type. */
const DisabledResults = Object.freeze({
	normal: Object.freeze({ status: "skipped", type: "normal", reason: "disabled" }),
	error: Object.freeze({ status: "skipped", type: "error", reason: "disabled" })
}) satisfies Readonly<Record<ResponseType, ResponseRenderResult>>;

/** Shared empty results keyed by semantic response type. */
const EmptyResults = Object.freeze({
	normal: Object.freeze({ status: "skipped", type: "normal", reason: "empty" }),
	error: Object.freeze({ status: "skipped", type: "error", reason: "empty" })
}) satisfies Readonly<Record<ResponseType, ResponseRenderResult>>;

/** The most characters a text response renders, so a file can't grow without bound. */
export const MAX_TEXT_LENGTH = 1_000_000;

/** The allowed fields at the root of a Discord response body. */
const ResponseBodyKeys = new Set(["allowed_mentions", "components", "content", "embeds", "flags"]);

/** The Discord embed properties accepted by response templates. */
const EmbedKeys = new Set([
	"author",
	"color",
	"description",
	"fields",
	"footer",
	"image",
	"thumbnail",
	"timestamp",
	"title",
	"type",
	"url",
	"video"
]);

/** Embed string properties removed when empty. */
const NormalizedEmbedStringKeys = ["title", "description", "url", "timestamp"] as const;

/** Embed media properties silently omitted when their URL is empty. */
const NormalizedEmbedMediaKeys = ["image", "thumbnail"] as const;

/** Properties that make a normalized embed visible. */
const VisibleEmbedKeys = [
	"title",
	"description",
	"author",
	"footer",
	"fields",
	"image",
	"thumbnail"
] as const;

/** Length-limited top-level embed strings. */
const EmbedStringLimits = [
	["title", 256],
	["description", 4_096]
] as const;

/** Optional top-level embed strings without dedicated length limits. */
const EmbedStringKeys = ["timestamp", "type", "url"] as const;

/** Optional embed author URL properties. */
const EmbedAuthorURLKeys = ["icon_url", "url"] as const;

/** Embed media properties requiring a non-empty URL when retained. */
const EmbedMediaKeys = ["image", "thumbnail", "video"] as const;

/** The properties accepted by a structural conditional. */
const ConditionalKeys = new Set(["$if", "$then", "$else"]);

/** The properties accepted by a structural loop. */
const LoopKeys = new Set(["$each", "$as", "$template", "$separator"]);

/** Compact runtime variable type tags. */
const enum VariableCheck {
	Boolean,
	Number,
	String,
	Collection,
	Nullable = 4
}

/**
 * Compiles a reusable response template into an immutable render plan.
 *
 * @param type The semantic outcome represented by the response.
 * @param variables The variables available to the response template.
 * @param template The template to compile.
 * @param enabled Whether delivery is enabled for the response.
 * @param format Whether the response renders to a message or to the text of a file.
 * @returns The immutable compiled response.
 * @throws A ResponseTemplateCompilationError when the template cannot be compiled safely.
 */
export function compileResponse(
	type: ResponseType,
	variables: ResponseVariableDefinitions,
	template: ResponseTemplate,
	enabled = true,
	format: ResponseFormat = "message"
): CompiledResponse {
	const variableNames: string[] = [];
	const variableDefinitions: ResponseVariableDefinition[] = [];
	const variableChecks: number[] = [];
	const collectionChecks: (CollectionVariableCheck | undefined)[] = [];
	const assignedIndexes = new Map<string, number>();

	const variableIndexes: VariableIndexResolver = {
		hasLocalScope: false,
		get(name) {
			const existing = assignedIndexes.get(name);
			if (existing !== undefined) return existing;

			if (!Object.hasOwn(variables, name)) return undefined;

			const definition = variables[name]!;
			const index = variableNames.length;

			variableNames.push(name);
			variableDefinitions.push(definition);
			variableChecks.push(compileVariableCheck(definition));

			if (definition.type === "collection") {
				collectionChecks.push(compileCollectionCheck(definition.items));
			} else {
				collectionChecks.push(undefined);
			}

			assignedIndexes.set(name, index);

			return index;
		},
		getDefinition(index) {
			return variableDefinitions[index]!;
		}
	};

	if (format === "text") assertTextTemplate(template);
	else assertRootTemplate(template);

	const root = compileResponseRoot(template, variableIndexes);
	const response: CompiledResponse = {
		enabled,
		type,
		format,
		variableNames,
		variableDefinitions,
		variableChecks,
		collectionChecks,
		root
	};

	// Text responses render without the message checks, so they're never prepared as messages.
	if (enabled && format === "message" && variableNames.length === 0) {
		const body = renderResponseRoot(root, EmptyVariableSlots);
		const finalized = finalizeResponseBody(body);

		if (finalized === EmptyResponseBody) {
			return { ...response, staticResult: { kind: StaticResultKind.Empty } };
		}

		if (finalized !== null) {
			return {
				...response,
				staticResult: { kind: StaticResultKind.Invalid, issue: finalized }
			};
		}

		const result = deepFreeze({
			status: "ready",
			type,
			body: body as ResponseBody
		}) satisfies ResponseReadyResult;

		return {
			...response,
			staticResult: { kind: StaticResultKind.Ready, result }
		};
	}

	return response;
}

/**
 * Renders one compiled response with runtime variables.
 *
 * @param response The compiled response to render.
 * @param guildId The guild whose configuration selected the response.
 * @param responseKey The stable response definition key.
 * @param variables The runtime response variables.
 * @returns A ready, skipped, or invalid render result.
 * @throws A TypeError when application code omits or mistypes a declared variable.
 */
export function renderCompiledResponse(
	response: CompiledResponse,
	guildId: Snowflake,
	responseKey: string,
	variables: Readonly<Record<string, unknown>>
): ResponseRenderResult {
	if (response.format === "text")
		return invalidResult(
			response,
			guildId,
			responseKey,
			"response.text_format",
			"A text response can't be sent as a message."
		);

	if (!response.enabled) return DisabledResults[response.type];

	if (response.staticResult) {
		switch (response.staticResult.kind) {
			case StaticResultKind.Ready:
				return response.staticResult.result;

			case StaticResultKind.Empty:
				return EmptyResults[response.type];

			case StaticResultKind.Invalid: {
				const { issue } = response.staticResult;

				return invalidResult(
					response,
					guildId,
					responseKey,
					issue.code,
					issue.message,
					issue.path
				);
			}
		}
	}

	const slots = resolveVariableSlots(response, responseKey, variables);
	const body = renderResponseRoot(response.root, slots);
	let finalized = finalizeResponseBody(body);
	let shortened = false;

	if (finalized === EmptyResponseBody) {
		return EmptyResults[response.type];
	}

	// Long values, such as a reported message, shouldn't stop the whole message from sending.
	if (finalized !== null && LengthIssueCodes.has(finalized.code) && shortenOversizedText(body)) {
		shortened = true;
		finalized = finalizeResponseBody(body);
		if (finalized === EmptyResponseBody) return EmptyResults[response.type];
	}

	if (finalized !== null) {
		return invalidResult(
			response,
			guildId,
			responseKey,
			finalized.code,
			finalized.message,
			finalized.path
		);
	}

	return shortened
		? { status: "ready", type: response.type, body: body as ResponseBody, shortened: true }
		: { status: "ready", type: response.type, body: body as ResponseBody };
}

/**
 * Renders a compiled text response to the plain text of a file. Its blocks are joined with a line
 * break, and text past {@link MAX_TEXT_LENGTH} is cut with a line saying so.
 *
 * @param response The compiled text response to render.
 * @param guildId The guild whose configuration selected the response.
 * @param responseKey The stable response definition key.
 * @param variables The runtime response variables.
 * @returns The rendered text, or why there is none.
 * @throws A TypeError when application code omits or mistypes a declared variable.
 */
export function renderCompiledText(
	response: CompiledResponse,
	guildId: Snowflake,
	responseKey: string,
	variables: Readonly<Record<string, unknown>>
): ResponseTextResult {
	if (response.format !== "text")
		return invalidResult(
			response,
			guildId,
			responseKey,
			"response.message_format",
			"A message response can't be rendered as text."
		);

	if (!response.enabled) return DisabledResults[response.type];

	const slots = resolveVariableSlots(response, responseKey, variables);
	const { content } = renderResponseRoot(response.root, slots) as { content?: unknown };
	const blocks = Array.isArray(content) ? content : [content];

	if (blocks.some(block => block !== undefined && typeof block !== "string"))
		return invalidResult(
			response,
			guildId,
			responseKey,
			"response.invalid_text",
			"Every block of a text response must render to text.",
			["content"]
		);

	const text = blocks.filter(block => typeof block === "string").join("\n");

	if (!text.trim()) return EmptyResults[response.type];
	if (text.length <= MAX_TEXT_LENGTH) return { status: "ready", type: response.type, text };

	return {
		status: "ready",
		type: response.type,
		text: `${text.slice(0, MAX_TEXT_LENGTH)}\n\n[Cut off: the file reached its ${MAX_TEXT_LENGTH.toLocaleString("en")}-character limit.]`
	};
}

/**
 * Compiles the known Discord response fields into direct root slots.
 *
 * @param template The root response template.
 * @param variableIndexes Response-variable slots keyed by name.
 * @returns The compiled response root.
 */
function compileResponseRoot(
	template: ResponseTemplate,
	variableIndexes: VariableIndexResolver
): CompiledResponseRoot {
	return {
		// Left out, Discord would ping everything mentioned, so a message pings nobody until it says.
		allowedMentions: compileValue(
			template.allowed_mentions ?? { parse: [] },
			variableIndexes,
			["allowed_mentions"]
		),
		components:
			template.components === undefined
				? undefined
				: compileValue(template.components, variableIndexes, ["components"]),
		content:
			template.content === undefined
				? undefined
				: compileValue(template.content, variableIndexes, ["content"]),
		embeds:
			template.embeds === undefined
				? undefined
				: compileValue(template.embeds, variableIndexes, ["embeds"]),
		flags:
			template.flags === undefined
				? undefined
				: compileValue(template.flags, variableIndexes, ["flags"])
	};
}

/**
 * Ensures the root template uses only supported Discord message fields.
 *
 * @param template The root response template.
 * @throws A ResponseTemplateCompilationError when an unknown field exists.
 */
function assertRootTemplate(template: ResponseTemplate): void {
	for (const key of Object.keys(template)) {
		if (!ResponseBodyKeys.has(key)) {
			throw new ResponseTemplateCompilationError(
				`Unknown response body property "${key}".`,
				[key]
			);
		}
	}
}

/**
 * Rejects a text template with anything but its content blocks.
 *
 * @param template The root text template.
 * @throws A ResponseTemplateCompilationError for any other property.
 */
function assertTextTemplate(template: ResponseTemplate): void {
	for (const key of Object.keys(template)) {
		if (key !== "content") {
			throw new ResponseTemplateCompilationError(
				`A text response only has content, not "${key}".`,
				[key]
			);
		}
	}
}

/**
 * Compiles one JSON-like template value.
 *
 * @param value The template value to compile.
 * @param variableIndexes Response-variable slots keyed by name.
 * @param path The path of the value in the response template.
 * @returns The compiled template node.
 */
function compileValue(
	value: ResponseTemplateValue,
	variableIndexes: VariableIndexResolver,
	path: (number | string)[]
): CompiledNode {
	if (path.length > 64) {
		throw new ResponseTemplateCompilationError(
			"Response templates cannot exceed 64 nested values.",
			path
		);
	}

	if (typeof value === "string") {
		if (!value.includes("${") && !value.includes("{{")) {
			return { kind: NodeKind.Literal, value };
		}

		const segments = parseStringSegments(value, variableIndexes, path);

		if (segments.length === 1 && segments[0]?.kind === SegmentKind.Literal) {
			return { kind: NodeKind.Literal, value: segments[0].value };
		}

		return { kind: NodeKind.String, segments };
	}

	if (typeof value === "number" || typeof value === "boolean" || value === null) {
		return { kind: NodeKind.Literal, value };
	}

	if (Array.isArray(value)) {
		// oxlint-disable-next-line unicorn/no-new-array -- Preallocation avoids resizing during compilation.
		const items = new Array<CompiledNode>(value.length);

		for (let index = 0; index < value.length; index += 1) {
			path.push(index);
			items[index] = compileValue(value[index]!, variableIndexes, path);
			path.pop();
		}

		return { kind: NodeKind.Array, items };
	}

	if (!isRecord(value)) {
		throw new ResponseTemplateCompilationError("Unsupported response template value.", path);
	}

	if (isLoopCandidate(value)) {
		return compileLoop(value, variableIndexes, path);
	}

	if (isConditionalCandidate(value)) {
		return compileConditional(value, variableIndexes, path);
	}

	if (Object.hasOwn(value, "$action")) assertTemplateAction(value, path);

	const keys: string[] = [];
	const values: CompiledNode[] = [];
	let base: Record<string, boolean | number | null | string> | undefined;

	for (const [key, child] of Object.entries(value)) {
		if (child === undefined) continue;

		path.push(key);
		const compiled = compileValue(child, variableIndexes, path);
		path.pop();

		if (compiled.kind === NodeKind.Literal) {
			base ??= {};
			base[key] = compiled.value;
			continue;
		}

		keys.push(key);
		values.push(compiled);
	}

	return { kind: NodeKind.Object, keys, values, base };
}

/**
 * Checks a button or dropdown option that runs a built-in action.
 *
 * @param value The template object holding `$action`.
 * @param path Where the object is in the template.
 * @throws A ResponseTemplateCompilationError when the action is unknown or lacks its target.
 */
function assertTemplateAction(value: Record<string, unknown>, path: (number | string)[]): void {
	const id = value.$action;
	if (typeof id !== "string" || id.includes("${") || id.includes("{{")) {
		throw new ResponseTemplateCompilationError(
			"An action must be written out, not built from variables.",
			[...path, "$action"]
		);
	}

	const action = getResponseAction(id);
	if (!action) {
		throw new ResponseTemplateCompilationError(`"${id}" isn't a known action.`, [
			...path,
			"$action"
		]);
	}

	const target = value.$target;
	if (target !== undefined && typeof target !== "string") {
		throw new ResponseTemplateCompilationError("An action's target must be text.", [
			...path,
			"$target"
		]);
	}

	if (action.target !== null && !action.targetDefaultsToClicker && !target) {
		throw new ResponseTemplateCompilationError(
			`"${action.label}" needs to know which ${action.target.replaceAll("_", " ")} it's for.`,
			[...path, "$target"]
		);
	}
}

/**
 * Compiles one structural collection loop.
 *
 * @param value The loop template object.
 * @param variableIndexes Root response-variable slots keyed by name.
 * @param path The path of the loop in the response template.
 * @returns The compiled collection loop.
 */
function compileLoop(
	value: Record<string, unknown>,
	variableIndexes: VariableIndexResolver,
	path: (number | string)[]
): CompiledLoopNode {
	for (const key of Object.keys(value)) {
		if (!LoopKeys.has(key)) {
			throw new ResponseTemplateCompilationError(
				`Unknown structural loop property "${key}".`,
				[...path, key]
			);
		}
	}

	if (typeof value.$each !== "string" || !isVariableName(value.$each)) {
		throw new ResponseTemplateCompilationError(
			"A structural loop requires a valid $each collection variable name.",
			[...path, "$each"]
		);
	}

	if (typeof value.$as !== "string" || !isLoopAlias(value.$as)) {
		throw new ResponseTemplateCompilationError(
			"A structural loop requires a valid $as alias.",
			[...path, "$as"]
		);
	}

	if (!("$template" in value)) {
		throw new ResponseTemplateCompilationError(
			"A structural loop requires a $template value.",
			[...path, "$template"]
		);
	}

	if (value.$separator !== undefined && typeof value.$separator !== "string") {
		throw new ResponseTemplateCompilationError(
			"A structural loop $separator must be a string.",
			[...path, "$separator"]
		);
	}

	const variableIndex = variableIndexes.get(value.$each);

	if (variableIndex === undefined) {
		throw new ResponseTemplateCompilationError(
			`Unknown response variable "${value.$each}".`,
			[...path, "$each"]
		);
	}

	// Inside a repeat, only an item's own lists can be repeated. Repeating a whole list again
	// would multiply the work by the list's length at every level.
	if (variableIndexes.hasLocalScope && variableIndex >= 0) {
		throw new ResponseTemplateCompilationError(
			"Inside a repeat, only a list belonging to the item can be repeated.",
			[...path, "$each"]
		);
	}

	const definition = variableIndexes.getDefinition(variableIndex);

	if (definition.type !== "collection") {
		throw new ResponseTemplateCompilationError(
			`Response variable "${value.$each}" is not a collection.`,
			[...path, "$each"]
		);
	}

	const template = value.$template as ResponseTemplateValue;
	const templateKind = templateValueKind(template);

	if (templateKind !== "string" && templateKind !== "object") {
		throw new ResponseTemplateCompilationError(
			"A structural loop template must produce a string or object.",
			[...path, "$template"]
		);
	}

	if (templateKind !== "string" && value.$separator !== undefined) {
		throw new ResponseTemplateCompilationError(
			"A structural loop $separator can only be used with string templates.",
			[...path, "$separator"]
		);
	}

	const itemNames: string[] = [];
	const itemSlots: number[] = [];
	const itemIndexes = new Map<string, number>();
	const ownDefinitions = new Map<number, ResponseVariableDefinition>();
	const locals = variableIndexes.locals ?? { count: 0 };
	const aliasPrefix = `${value.$as}.`;
	const scopedIndexes: VariableIndexResolver = {
		hasLocalScope: true,
		locals,
		get(name) {
			// An alias reused by an inner loop names that loop's item, not this one's.
			if (!name.startsWith(aliasPrefix)) return variableIndexes.get(name);

			const property = name.slice(aliasPrefix.length);
			if (!property || property.includes(".")) return undefined;
			if (!Object.hasOwn(definition.items, property)) return undefined;

			const existing = itemIndexes.get(property);
			if (existing !== undefined) return -existing - 1;

			const slot = locals.count;
			locals.count += 1;
			itemNames.push(property);
			itemSlots.push(slot);
			itemIndexes.set(property, slot);
			ownDefinitions.set(slot, definition.items[property]!);

			return -slot - 1;
		},
		getDefinition(index) {
			return (
				(index < 0 ? ownDefinitions.get(-index - 1) : undefined) ??
				variableIndexes.getDefinition(index)
			);
		}
	};

	path.push("$template");
	const compiledTemplate = compileValue(template, scopedIndexes, path);
	path.pop();

	return {
		kind: NodeKind.Loop,
		variableIndex,
		itemNames,
		itemSlots,
		template: compiledTemplate,
		output: templateKind === "string" ? LoopOutput.String : LoopOutput.Array,
		separator: (value.$separator as string | undefined) ?? ""
	};
}

/**
 * Compiles one structural conditional node.
 *
 * @param value The conditional template object.
 * @param variableIndexes Response-variable slots keyed by name.
 * @param path The path of the conditional in the response template.
 * @returns The compiled structural conditional.
 */
function compileConditional(
	value: Record<string, unknown>,
	variableIndexes: VariableIndexResolver,
	path: (number | string)[]
): CompiledConditionalNode {
	for (const key of Object.keys(value)) {
		if (!ConditionalKeys.has(key)) {
			throw new ResponseTemplateCompilationError(
				`Unknown structural conditional property "${key}".`,
				[...path, key]
			);
		}
	}

	if (!("$then" in value)) {
		throw new ResponseTemplateCompilationError(
			"A structural conditional requires a $then value.",
			[...path, "$then"]
		);
	}

	const condition = ResponseConditions.compile({
		condition: value.$if,
		resolver: variableIndexes,
		path: [...path, "$if"]
	});

	const truthyValue = value.$then as ResponseTemplateValue;
	const falsyValue = value.$else as ResponseTemplateValue | undefined;

	if ("$else" in value && templateValueKind(truthyValue) !== templateValueKind(falsyValue)) {
		throw new ResponseTemplateCompilationError(
			"A structural conditional must use the same value type in both branches.",
			path
		);
	}

	path.push("$then");
	const truthy = compileValue(truthyValue, variableIndexes, path);
	path.pop();

	let falsy: CompiledNode | undefined;

	if (falsyValue !== undefined) {
		path.push("$else");
		falsy = compileValue(falsyValue, variableIndexes, path);
		path.pop();
	}

	return {
		kind: NodeKind.Conditional,
		condition,
		truthy,
		falsy
	};
}

/**
 * Parses a complete template string into compiled segments.
 *
 * @param source The template string to parse.
 * @param variableIndexes Response-variable slots keyed by name.
 * @param path The path of the string in the response template.
 * @returns The compiled string segments.
 */
function parseStringSegments(
	source: string,
	variableIndexes: VariableIndexResolver,
	path: readonly (number | string)[]
): readonly CompiledStringSegment[] {
	const parsed = parseStringBranch(source, 0, variableIndexes, path);

	if (parsed.terminator !== null) {
		throw new ResponseTemplateCompilationError(
			`Response template contains an unmatched {{${parsed.terminator}}} token.`,
			path
		);
	}

	return parsed.segments;
}

/**
 * Parses one inline conditional branch.
 *
 * @param source The complete template string.
 * @param start The source offset where this branch begins.
 * @param variableIndexes Response-variable slots keyed by name.
 * @param path The path of the string in the response template.
 * @param depth The number of enclosing inline condition blocks.
 * @returns The compiled branch and its terminator.
 */
function parseStringBranch(
	source: string,
	start: number,
	variableIndexes: VariableIndexResolver,
	path: readonly (number | string)[],
	depth = 0
): ParsedStringBranch {
	if (depth > 32) {
		throw new ResponseTemplateCompilationError(
			"Inline conditions cannot exceed 32 nested blocks.",
			path
		);
	}

	const segments: CompiledStringSegment[] = [];
	let cursor = start;
	let literalStart = start;

	while (cursor < source.length) {
		if (source.startsWith("${", cursor)) {
			appendLiteral(segments, source.slice(literalStart, cursor));

			const end = source.indexOf("}", cursor + 2);
			if (end === -1) {
				throw new ResponseTemplateCompilationError(
					"Response template contains an unclosed variable token.",
					path
				);
			}

			const token = source.slice(cursor + 2, end);
			const [name = "", ...transformNames] = token.split("|").map(part => part.trim());
			const variableIndex = resolveVariableIndex(name, variableIndexes, path);
			const { transforms, limit } = compileStringTransforms(transformNames, path);

			segments.push({
				kind: SegmentKind.Variable,
				variableIndex,
				...(transforms.length ? { transforms } : {}),
				...(limit === undefined ? {} : { limit })
			});

			cursor = end + 1;
			literalStart = cursor;
			continue;
		}

		if (source.startsWith("{{#if", cursor)) {
			appendLiteral(segments, source.slice(literalStart, cursor));

			if (!isWhitespace(source[cursor + 5])) {
				throw new ResponseTemplateCompilationError(
					"Response template contains a malformed {{#if}} token.",
					path
				);
			}

			const tokenEnd = ResponseConditions.inlineEnd(source, cursor + 5);
			if (tokenEnd === -1) {
				throw new ResponseTemplateCompilationError(
					"Response template contains an unclosed {{#if}} token.",
					path
				);
			}

			const condition = ResponseConditions.compile({
				condition: source.slice(cursor + 5, tokenEnd).trim(),
				resolver: variableIndexes,
				path
			});
			const truthy = parseStringBranch(
				source,
				tokenEnd + 2,
				variableIndexes,
				path,
				depth + 1
			);

			if (truthy.terminator === null) {
				throw new ResponseTemplateCompilationError(
					"Response template contains an unclosed {{#if}} block.",
					path
				);
			}

			let falsy: readonly CompiledStringSegment[] = [];
			let offset = truthy.offset;

			if (truthy.terminator === "else") {
				const parsedFalsy = parseStringBranch(
					source,
					truthy.offset,
					variableIndexes,
					path,
					depth + 1
				);

				if (parsedFalsy.terminator !== "end") {
					throw new ResponseTemplateCompilationError(
						"Response template contains an unclosed {{#if}} block.",
						path
					);
				}

				falsy = parsedFalsy.segments;
				offset = parsedFalsy.offset;
			}

			segments.push({
				kind: SegmentKind.Conditional,
				condition,
				truthy: truthy.segments,
				falsy
			});
			cursor = offset;
			literalStart = cursor;
			continue;
		}

		if (source.startsWith("{{else}}", cursor)) {
			appendLiteral(segments, source.slice(literalStart, cursor));
			return { segments, offset: cursor + 8, terminator: "else" };
		}

		if (source.startsWith("{{/if}}", cursor)) {
			appendLiteral(segments, source.slice(literalStart, cursor));
			return { segments, offset: cursor + 7, terminator: "end" };
		}

		if (
			source.startsWith("{{#if", cursor) ||
			source.startsWith("{{else", cursor) ||
			source.startsWith("{{/if", cursor)
		) {
			throw new ResponseTemplateCompilationError(
				"Response template contains a malformed conditional token.",
				path
			);
		}

		cursor += 1;
	}

	appendLiteral(segments, source.slice(literalStart));
	return { segments, offset: source.length, terminator: null };
}

/**
 * Adds non-empty literal text to a compiled string.
 *
 * @param segments The destination segment list.
 * @param value The literal text to append.
 */
function appendLiteral(segments: CompiledStringSegment[], value: string): void {
	if (value) segments.push({ kind: SegmentKind.Literal, value });
}

/**
 * Resolves and validates a response-variable slot.
 *
 * @param name The variable name found in the template.
 * @param variableIndexes Response-variable slots keyed by name.
 * @param path The path of the containing template value.
 * @returns The numeric variable slot.
 */
function resolveVariableIndex(
	name: string,
	variableIndexes: VariableIndexResolver,
	path: readonly (number | string)[]
): number {
	if (!isVariableName(name)) {
		throw new ResponseTemplateCompilationError(
			`Invalid response variable name "${name}".`,
			path
		);
	}

	const index = variableIndexes.get(name);

	if (index === undefined) {
		throw new ResponseTemplateCompilationError(`Unknown response variable "${name}".`, path);
	}

	if (variableIndexes.getDefinition(index).type === "collection") {
		throw new ResponseTemplateCompilationError(
			`Collection response variable "${name}" can only be used by $each.`,
			path
		);
	}

	return index;
}

/** The longest `truncate` limit. No single Discord message field holds more than this. */
const MAX_TRUNCATE_LIMIT = 6_000;

/**
 * Compiles variable-transform names into compact render operations.
 *
 * @param names The transform names declared after a variable token, such as `lower` or
 * `truncate:512`.
 * @param path The path of the containing template value.
 * @returns The case transformations in their declared order, and the length limit if any.
 */
function compileStringTransforms(
	names: readonly string[],
	path: readonly (number | string)[]
): { transforms: readonly StringTransform[]; limit: number | undefined } {
	const transforms: StringTransform[] = [];
	let limit: number | undefined;

	for (const entry of names) {
		const separator = entry.indexOf(":");
		const name = (separator === -1 ? entry : entry.slice(0, separator)).trim();
		const argument = separator === -1 ? null : entry.slice(separator + 1).trim();

		if (name === "truncate") {
			if (limit !== undefined)
				throw new ResponseTemplateCompilationError(
					'A variable can only be truncated once. Keep the shorter "truncate".',
					path
				);
			if (argument === null || !/^\d+$/.test(argument))
				throw new ResponseTemplateCompilationError(
					'"truncate" needs a length, such as ${message_content|truncate:512}.',
					path
				);
			limit = Number(argument);
			if (limit < 1 || limit > MAX_TRUNCATE_LIMIT)
				throw new ResponseTemplateCompilationError(
					`"truncate" needs a length from 1 to ${MAX_TRUNCATE_LIMIT.toLocaleString("en-US")}.`,
					path
				);
			continue;
		}

		if (argument !== null)
			throw new ResponseTemplateCompilationError(
				`The "${name}" transform doesn't take a value.`,
				path
			);

		switch (name) {
			case "lower":
				transforms.push(StringTransform.Lower);
				break;

			case "upper":
				transforms.push(StringTransform.Upper);
				break;

			case "capitalize":
				transforms.push(StringTransform.Capitalize);
				break;

			default:
				throw new ResponseTemplateCompilationError(
					`Unknown response variable transform "${name}".`,
					path
				);
		}
	}

	return { transforms, limit };
}

/**
 * Encodes a response-variable definition for inexpensive runtime validation.
 *
 * @param definition The variable definition to encode.
 * @returns The compact type and nullability check.
 */
function compileVariableCheck(definition: ResponseVariableDefinition): number {
	let check: VariableCheck;

	switch (definition.type) {
		case "boolean":
			check = VariableCheck.Boolean;
			break;

		case "number":
			check = VariableCheck.Number;
			break;

		case "string":
			check = VariableCheck.String;
			break;

		case "collection":
			return VariableCheck.Collection;
	}

	return "nullable" in definition && definition.nullable === true
		? check | VariableCheck.Nullable
		: check;
}

/**
 * Prepares the checks for a collection's items, and for any lists inside them.
 *
 * @param items The definitions of an item's properties.
 * @returns The checks, in property order.
 */
function compileCollectionCheck(items: ResponseVariableDefinitions): CollectionVariableCheck {
	const names = Object.keys(items);

	return {
		names,
		checks: names.map(name => compileVariableCheck(items[name]!)),
		definitions: items,
		nested: names.map(name => {
			const definition = items[name]!;
			return definition.type === "collection"
				? compileCollectionCheck(definition.items)
				: undefined;
		})
	};
}

/**
 * Resolves runtime variables into the compiled response's numeric slots.
 *
 * @param response The compiled response being rendered.
 * @param responseKey The response definition key used in errors.
 * @param variables The values supplied by application code.
 * @returns The resolved variable slots.
 */
function resolveVariableSlots(
	response: CompiledResponse,
	responseKey: string,
	variables: Readonly<Record<string, unknown>>
): readonly unknown[] {
	if (response.variableNames.length === 0) return EmptyVariableSlots;

	// oxlint-disable-next-line unicorn/no-new-array -- This hot path fills every slot immediately.
	const slots = new Array<unknown>(response.variableNames.length);

	for (let index = 0; index < response.variableNames.length; index += 1) {
		const name = response.variableNames[index]!;
		const check = response.variableChecks[index]!;

		if (!Object.hasOwn(variables, name)) {
			throw new TypeError(
				`Response "${responseKey}" is missing required variable "${name}".`
			);
		}

		const value = variables[name];
		const definition = response.variableDefinitions[index]!;

		if (definition.type === "collection") {
			assertCollectionVariable({
				responseKey,
				name,
				value,
				properties: response.collectionChecks[index]!
			});
			slots[index] = value;
			continue;
		}

		if (value === null) {
			if ((check & VariableCheck.Nullable) === 0) {
				throw new TypeError(
					`Response "${responseKey}" variable "${name}" does not accept null.`
				);
			}

			slots[index] = null;
			continue;
		}

		const expected = check & ~VariableCheck.Nullable;
		const valid =
			(expected === VariableCheck.Boolean && typeof value === "boolean") ||
			(expected === VariableCheck.Number && typeof value === "number") ||
			(expected === VariableCheck.String && typeof value === "string");

		if (!valid) {
			throw new TypeError(
				`Response "${responseKey}" variable "${name}" must be a ${definition.type}.`
			);
		}

		slots[index] = value;
	}

	return slots;
}

/**
 * Validates every declared collection property using precompiled checks.
 * Diagnostic paths are built only after a property fails validation.
 *
 * @param data - The collection, compiled property checks, and diagnostic context.
 * @throws TypeError - If the collection or any declared item property is invalid.
 */
function assertCollectionVariable(data: {
	responseKey: string;
	name: string;
	value: unknown;
	properties: CollectionVariableCheck;
}): void {
	const { responseKey, name, value, properties } = data;
	if (!Array.isArray(value)) {
		throw new TypeError(`Response "${responseKey}" variable "${name}" must be a collection.`);
	}

	for (let index = 0; index < value.length; index += 1) {
		const item = value[index];
		if (!isRecord(item)) {
			throw new TypeError(
				`Response "${responseKey}" variable "${name}[${index}]" must be an object.`
			);
		}

		for (let propertyIndex = 0; propertyIndex < properties.names.length; propertyIndex += 1) {
			const property = properties.names[propertyIndex]!;
			const check = properties.checks[propertyIndex]!;
			if (!Object.hasOwn(item, property)) {
				throw new TypeError(
					`Response "${responseKey}" variable "${name}[${index}].${property}" is missing.`
				);
			}

			const propertyValue = item[property];
			const nested = properties.nested[propertyIndex];

			if (nested) {
				assertCollectionVariable({
					responseKey,
					name: `${name}[${index}].${property}`,
					value: propertyValue,
					properties: nested
				});
				continue;
			}

			const expected = check & ~VariableCheck.Nullable;
			const valid =
				propertyValue === null
					? (check & VariableCheck.Nullable) !== 0
					: (expected === VariableCheck.Boolean &&
							typeof propertyValue === "boolean") ||
						(expected === VariableCheck.Number &&
							typeof propertyValue === "number") ||
						(expected === VariableCheck.String &&
							typeof propertyValue === "string");

			if (valid) continue;

			const path = `${name}[${index}].${property}`;
			const definition = properties.definitions[property]!;

			if (propertyValue === null) {
				throw new TypeError(
					`Response "${responseKey}" variable "${path}" does not accept null.`
				);
			}

			throw new TypeError(
				`Response "${responseKey}" variable "${path}" must be a ${definition.type}.`
			);
		}
	}
}

/**
 * Renders the known response fields without constructing an intermediate root node.
 *
 * @param root The compiled response root.
 * @param slots The resolved runtime variable slots.
 * @returns The freshly rendered response body.
 */
function renderResponseRoot(
	root: CompiledResponseRoot,
	slots: readonly unknown[]
): Record<string, unknown> {
	const body: Record<string, unknown> = {};
	let value: unknown | typeof OmittedValue;

	if (root.content) {
		value = renderNode(root.content, slots);
		if (value !== OmittedValue) body.content = value;
	}

	if (root.embeds) {
		value = renderNode(root.embeds, slots);
		if (value !== OmittedValue) body.embeds = value;
	}

	if (root.components) {
		value = renderNode(root.components, slots);
		if (value !== OmittedValue) body.components = value;
	}

	if (root.allowedMentions) {
		value = renderNode(root.allowedMentions, slots);
		if (value !== OmittedValue) body.allowed_mentions = value;
	}

	if (root.flags) {
		value = renderNode(root.flags, slots);
		if (value !== OmittedValue) body.flags = value;
	}

	return body;
}

/**
 * Renders one compiled template node.
 *
 * @param node The compiled node to render.
 * @param slots The resolved runtime variable slots.
 * @returns The rendered value or the omission sentinel.
 */
function renderNode(
	node: CompiledNode,
	slots: readonly unknown[],
	localSlots?: readonly unknown[]
): unknown | typeof OmittedValue {
	switch (node.kind) {
		case NodeKind.Literal:
			return node.value;

		case NodeKind.String:
			return renderStringSegments(node.segments, slots, localSlots);

		case NodeKind.Conditional: {
			const branch = ResponseConditions.evaluate({
				condition: node.condition,
				slots,
				localSlots
			})
				? node.truthy
				: node.falsy;
			return branch ? renderNode(branch, slots, localSlots) : OmittedValue;
		}

		case NodeKind.Loop: {
			const collection = resolveSlot(
				node.variableIndex,
				slots,
				localSlots
			) as readonly Readonly<Record<string, unknown>>[];
			const rendered: unknown[] = [];

			for (const item of collection) {
				// An inner loop keeps the outer items' slots and adds its own after them.
				const itemSlots: unknown[] = localSlots ? localSlots.slice() : [];
				for (let index = 0; index < node.itemNames.length; index += 1) {
					itemSlots[node.itemSlots[index]!] = item[node.itemNames[index]!];
				}
				const value = renderNode(node.template, slots, itemSlots);
				if (value !== OmittedValue) rendered.push(value);
			}

			return node.output === LoopOutput.String ? rendered.join(node.separator) : rendered;
		}

		case NodeKind.Array: {
			const rendered: unknown[] = [];

			for (const item of node.items) {
				const value = renderNode(item, slots, localSlots);
				if (value === OmittedValue) continue;

				if (item.kind === NodeKind.Loop && Array.isArray(value)) {
					rendered.push(...value);
				} else {
					rendered.push(value);
				}
			}

			return rendered;
		}

		case NodeKind.Object: {
			const rendered: Record<string, unknown> = node.base ? { ...node.base } : {};

			for (let index = 0; index < node.keys.length; index += 1) {
				const value = renderNode(node.values[index]!, slots, localSlots);
				if (value !== OmittedValue) rendered[node.keys[index]!] = value;
			}

			return rendered;
		}
	}
}

/**
 * Renders parsed template-string segments.
 *
 * @param segments The compiled string segments.
 * @param slots The resolved runtime variable slots.
 * @returns The rendered string.
 */
function renderStringSegments(
	segments: readonly CompiledStringSegment[],
	slots: readonly unknown[],
	localSlots?: readonly unknown[]
): string {
	let output = "";

	for (const segment of segments) {
		switch (segment.kind) {
			case SegmentKind.Literal:
				output += segment.value;
				break;

			case SegmentKind.Variable: {
				const value = stringifyVariable(
					resolveSlot(segment.variableIndex, slots, localSlots)
				);
				const transformed = segment.transforms
					? transformString(value, segment.transforms)
					: value;
				output +=
					segment.limit === undefined
						? transformed
						: truncateText(transformed, segment.limit);
				break;
			}

			case SegmentKind.Conditional:
				output += renderStringSegments(
					ResponseConditions.evaluate({
						condition: segment.condition,
						slots,
						localSlots
					})
						? segment.truthy
						: segment.falsy,
					slots,
					localSlots
				);
				break;
		}
	}

	return output;
}

/**
 * Resolves a root or loop-local compiled variable index.
 *
 * @param index The compiled variable index.
 * @param slots Root response-variable slots.
 * @param localSlots Current loop-item slots, when rendering a loop.
 * @returns The referenced runtime value.
 */
function resolveSlot(
	index: number,
	slots: readonly unknown[],
	localSlots?: readonly unknown[]
): unknown {
	return index < 0 ? localSlots?.[-index - 1] : slots[index];
}

/**
 * Normalizes and validates a freshly rendered response body.
 *
 * @param body The rendered response body to finalize in place.
 * @returns The first issue, an empty-body sentinel, or null when ready.
 */
function finalizeResponseBody(
	body: Record<string, unknown>
): ResponseBodyIssue | typeof EmptyResponseBody | null {
	const normalizationIssue = normalizeResponseBody(body);
	const actionIssue = applyResponseActions(body);

	if (!hasVisibleContent(body)) return EmptyResponseBody;
	if (actionIssue) return actionIssue;
	if (normalizationIssue) return normalizationIssue;
	return inspectResponseBody(body);
}

/** Issues that can come from text running past one of Discord's per-field limits. */
const LengthIssueCodes = new Set([
	"response.content_too_long",
	"response.embed_property_too_long",
	"response.invalid_embed_author",
	"response.invalid_embed_footer",
	"response.invalid_embed_field",
	"response.invalid_components"
]);

/**
 * Shortens every text field in a rendered body that is over Discord's limit for it, using the same
 * cut as `truncate`. This only runs after a body has already failed a length check, so messages
 * that fit never pay for it.
 *
 * @param body The rendered response body, changed in place.
 * @returns Whether any field was shortened.
 */
function shortenOversizedText(body: Record<string, unknown>): boolean {
	let shortened = false;
	const fit = (holder: Record<string, unknown>, key: string, limit: number): void => {
		const value = holder[key];
		if (typeof value === "string" && value.length > limit) {
			holder[key] = truncateText(value, limit);
			shortened = true;
		}
	};

	fit(body, "content", 2_000);

	if (Array.isArray(body.embeds))
		for (const embed of body.embeds) {
			if (!isRecord(embed)) continue;
			fit(embed, "title", 256);
			fit(embed, "description", 4_096);
			if (isRecord(embed.author)) fit(embed.author, "name", 256);
			if (isRecord(embed.footer)) fit(embed.footer, "text", 2_048);
			if (Array.isArray(embed.fields))
				for (const field of embed.fields) {
					if (!isRecord(field)) continue;
					fit(field, "name", 256);
					fit(field, "value", 1_024);
				}
		}

	const visit = (components: unknown): void => {
		if (!Array.isArray(components)) return;
		for (const component of components) {
			if (!isRecord(component)) continue;
			const type = Number(component.type);
			if (type === 10) fit(component, "content", 4_000);
			if (type === 2) fit(component, "label", 80);
			if (type >= 3 && type <= 8) fit(component, "placeholder", 150);
			if (Array.isArray(component.options))
				for (const option of component.options) {
					if (!isRecord(option)) continue;
					fit(option, "label", 100);
					fit(option, "description", 100);
				}
			visit(component.components);
			if (isRecord(component.accessory)) visit([component.accessory]);
		}
	};
	visit(body.components);

	return shortened;
}

/** Matches the Discord IDs that user actions take as targets. */
const ActionTargetPattern = /^\d{17,20}$/;

/**
 * Checks a target against what its action takes: a Discord ID for a user, and otherwise a record's
 * ID, counted from 1 in each server.
 *
 * @param action The action.
 * @param value The target.
 * @returns Whether it fits.
 */
function isActionTarget(action: ResponseActionDefinition, value: string): boolean {
	if (action.target === null || action.target === "user") return ActionTargetPattern.test(value);

	return /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2_147_483_647;
}

/**
 * Replaces each `$action` in a rendered body with the custom ID or option value the bot routes,
 * so the message Discord receives only has its own fields.
 *
 * @param body The rendered response body, changed in place.
 * @returns The first problem found, or null when every action rendered.
 */
function applyResponseActions(body: Record<string, unknown>): ResponseBodyIssue | null {
	let buttons = 0;
	let selects = 0;
	let found: ResponseBodyIssue | null = null;

	const target = (
		holder: Record<string, unknown>,
		path: readonly (number | string)[]
	): { action: string; target: string } | null => {
		const id = String(holder.$action);
		const action = getResponseAction(id);
		const value = typeof holder.$target === "string" ? holder.$target.trim() : "";
		delete holder.$action;
		delete holder.$target;

		if (!action) {
			found ??= issue("response.unknown_action", `"${id}" isn't a known action.`, path);
			return null;
		}
		if (value && !isActionTarget(action, value)) {
			found ??= issue(
				"response.invalid_action_target",
				`"${action.label}" needs an ID as its target, but got "${value.slice(0, 40)}".`,
				path
			);
			return null;
		}
		if (!value && action.target !== null && !action.targetDefaultsToClicker) {
			found ??= issue(
				"response.missing_action_target",
				`"${action.label}" has no target, so it can't run.`,
				path
			);
			return null;
		}
		return { action: id, target: value };
	};

	const visit = (value: unknown, path: (number | string)[]): void => {
		if (Array.isArray(value)) {
			value.forEach((child, index) => visit(child, [...path, index]));
			return;
		}
		if (!isRecord(value)) return;

		if (value.type === 2 && Object.hasOwn(value, "$action")) {
			if (value.style === 5 || value.style === 6) {
				delete value.$action;
				delete value.$target;
				found ??= issue(
					"response.link_button_action",
					"Link and purchase buttons can't run actions.",
					path
				);
			} else {
				const invocation = target(value, path);
				if (invocation)
					value.custom_id = encodeActionButton(
						invocation.action,
						invocation.target,
						buttons++
					);
			}
		}

		if (value.type === 3 && Array.isArray(value.options)) {
			const options = value.options.filter(isRecord);
			const withActions = options.filter(option => Object.hasOwn(option, "$action"));
			if (withActions.length) {
				if (withActions.length !== options.length) {
					found ??= issue(
						"response.mixed_action_options",
						"Every option in a dropdown that runs actions needs an action.",
						[...path, "options"]
					);
				}
				value.custom_id = `${ACTION_SELECT_PREFIX}${selects++}`;
				options.forEach((option, index) => {
					if (!Object.hasOwn(option, "$action")) return;
					const invocation = target(option, [...path, "options", index]);
					if (invocation)
						option.value = encodeActionOption(
							invocation.action,
							invocation.target
						);
				});
			}
		}

		visit(value.components, [...path, "components"]);
		visit(value.accessory, [...path, "accessory"]);
	};

	visit(body.components, ["components"]);
	return found;
}

/**
 * Removes empty optional values from a freshly rendered response body.
 *
 * @param body The rendered response body to normalize in place.
 * @returns The first embed issue, or null when all retained embeds are valid.
 */
function normalizeResponseBody(body: Record<string, unknown>): ResponseBodyIssue | null {
	removeEmptyString(body, "content");
	removeEmptyArray(body, "components");

	if (!Array.isArray(body.embeds)) return null;

	let writeIndex = 0;
	let characters = 0;
	let firstIssue: ResponseBodyIssue | null = null;

	for (const value of body.embeds) {
		if (!isRecord(value)) continue;

		const embed = normalizeEmbed(value);
		if (embed === null) continue;

		body.embeds[writeIndex] = embed;

		if (firstIssue === null) {
			const inspected = inspectEmbed(embed, writeIndex);
			firstIssue = inspected.issue;
			characters += inspected.characters;
		}

		writeIndex += 1;
	}

	body.embeds.length = writeIndex;

	if (writeIndex === 0) {
		delete body.embeds;
		return null;
	}

	if (writeIndex > 10) {
		return issue(
			"response.too_many_embeds",
			"A response cannot contain more than 10 embeds.",
			["embeds"]
		);
	}

	if (firstIssue) return firstIssue;

	if (characters > 6_000) {
		return issue(
			"response.embeds_too_long",
			"Response embeds exceed Discord's combined 6,000-character limit.",
			["embeds"]
		);
	}

	return null;
}

/**
 * Removes empty optional values from one rendered embed.
 *
 * @param value The rendered embed to normalize.
 * @returns The normalized embed, or null when the embed has no visible content.
 */
function normalizeEmbed(value: Record<string, unknown>): Record<string, unknown> | null {
	const embed = value;

	for (const key of NormalizedEmbedStringKeys) {
		removeEmptyString(embed, key);
	}

	for (const key of NormalizedEmbedMediaKeys) {
		const media = embed[key];
		if (!isRecord(media) || !isNonEmptyString(media.url)) delete embed[key];
	}

	if (isRecord(embed.author)) {
		const author = embed.author;
		removeEmptyString(author, "url");
		removeEmptyString(author, "icon_url");

		if (!isNonEmptyString(author.name)) delete embed.author;
		else embed.author = author;
	}

	if (isRecord(embed.footer)) {
		const footer = embed.footer;
		removeEmptyString(footer, "icon_url");

		if (!isNonEmptyString(footer.text)) delete embed.footer;
		else embed.footer = footer;
	}

	if (Array.isArray(embed.fields)) {
		let writeIndex = 0;

		for (const field of embed.fields) {
			if (!isRecord(field)) continue;
			if (!isNonEmptyString(field.name) || !isNonEmptyString(field.value)) continue;

			embed.fields[writeIndex++] = field;
		}

		embed.fields.length = writeIndex;
		if (writeIndex === 0) delete embed.fields;
	}

	for (const key of VisibleEmbedKeys) {
		if (embed[key] !== undefined) return embed;
	}

	return null;
}

/**
 * Inspects Discord message constraints that depend on rendered values.
 *
 * @param body The normalized response body.
 * @returns The first discovered issue, or null when the body is deliverable.
 */
function inspectResponseBody(body: Record<string, unknown>): ResponseBodyIssue | null {
	if (body.content !== undefined) {
		if (typeof body.content !== "string") {
			return issue("response.invalid_content", "Response content must be a string.", [
				"content"
			]);
		}

		if (body.content.length > 2_000) {
			return issue(
				"response.content_too_long",
				"Response content exceeds Discord's 2,000-character limit.",
				["content"]
			);
		}
	}

	if (body.embeds !== undefined && !Array.isArray(body.embeds)) {
		return issue("response.invalid_embeds", "Response embeds must be an array.", ["embeds"]);
	}

	const componentIssue = inspectMessageComponents(body);
	if (componentIssue) return componentIssue;

	if (body.allowed_mentions !== undefined && !isRecord(body.allowed_mentions)) {
		return issue(
			"response.invalid_allowed_mentions",
			"Response allowed_mentions must be an object.",
			["allowed_mentions"]
		);
	}

	if (body.flags !== undefined && typeof body.flags !== "number") {
		return issue("response.invalid_flags", "Response flags must be numeric.", ["flags"]);
	}

	return null;
}

/**
 * Inspects one rendered Discord embed.
 *
 * @param embed The embed to inspect.
 * @param index The embed's index in the response.
 * @returns A possible issue and the embed's visible character count.
 */
function inspectEmbed(
	embed: Record<string, unknown>,
	index: number
): { readonly issue: ResponseBodyIssue | null; readonly characters: number } {
	let characters = 0;

	for (const key of Object.keys(embed)) {
		if (!EmbedKeys.has(key)) {
			return {
				issue: issue(
					"response.unknown_embed_property",
					`The rendered embed contains unknown property "${key}".`,
					["embeds", index, key]
				),
				characters
			};
		}
	}

	for (const [key, limit] of EmbedStringLimits) {
		const value = embed[key];
		if (value === undefined) continue;

		if (typeof value !== "string") {
			return {
				issue: issue(
					"response.invalid_embed_property",
					`Embed ${key} must be a string.`,
					["embeds", index, key]
				),
				characters
			};
		}

		if (value.length > limit) {
			return {
				issue: issue(
					"response.embed_property_too_long",
					`Embed ${key} exceeds Discord's ${limit}-character limit.`,
					["embeds", index, key]
				),
				characters
			};
		}

		characters += value.length;
	}

	for (const key of EmbedStringKeys) {
		if (embed[key] !== undefined && typeof embed[key] !== "string") {
			return {
				issue: issue(
					"response.invalid_embed_property",
					`Embed ${key} must be a string.`,
					["embeds", index, key]
				),
				characters
			};
		}
	}

	if (
		embed.color !== undefined &&
		(typeof embed.color !== "number" ||
			!Number.isInteger(embed.color) ||
			embed.color < 0 ||
			embed.color > 0xffffff)
	) {
		return {
			issue: issue(
				"response.invalid_embed_color",
				"Embed color must be an integer between 0 and 16,777,215.",
				["embeds", index, "color"]
			),
			characters
		};
	}

	if (embed.author !== undefined && !isRecord(embed.author)) {
		return {
			issue: issue("response.invalid_embed_author", "An embed author must be an object.", [
				"embeds",
				index,
				"author"
			]),
			characters
		};
	}

	if (isRecord(embed.author)) {
		const name = embed.author.name;
		if (typeof name !== "string" || name.length > 256) {
			return {
				issue: issue(
					"response.invalid_embed_author",
					"An embed author requires a name no longer than 256 characters.",
					["embeds", index, "author", "name"]
				),
				characters
			};
		}

		characters += name.length;

		for (const key of EmbedAuthorURLKeys) {
			if (embed.author[key] !== undefined && typeof embed.author[key] !== "string") {
				return {
					issue: issue(
						"response.invalid_embed_author",
						`Embed author ${key} must be a string.`,
						["embeds", index, "author", key]
					),
					characters
				};
			}
		}
	}

	if (embed.footer !== undefined && !isRecord(embed.footer)) {
		return {
			issue: issue("response.invalid_embed_footer", "An embed footer must be an object.", [
				"embeds",
				index,
				"footer"
			]),
			characters
		};
	}

	if (isRecord(embed.footer)) {
		const text = embed.footer.text;
		if (typeof text !== "string" || text.length > 2_048) {
			return {
				issue: issue(
					"response.invalid_embed_footer",
					"An embed footer requires text no longer than 2,048 characters.",
					["embeds", index, "footer", "text"]
				),
				characters
			};
		}

		characters += text.length;

		if (embed.footer.icon_url !== undefined && typeof embed.footer.icon_url !== "string") {
			return {
				issue: issue(
					"response.invalid_embed_footer",
					"Embed footer icon_url must be a string.",
					["embeds", index, "footer", "icon_url"]
				),
				characters
			};
		}
	}

	for (const key of EmbedMediaKeys) {
		const media = embed[key];
		if (media === undefined) continue;

		if (!isRecord(media) || !isNonEmptyString(media.url)) {
			return {
				issue: issue(
					"response.invalid_embed_media",
					`Embed ${key} requires a non-empty URL.`,
					["embeds", index, key, "url"]
				),
				characters
			};
		}
	}

	if (embed.fields !== undefined) {
		if (!Array.isArray(embed.fields) || embed.fields.length > 25) {
			return {
				issue: issue(
					"response.invalid_embed_fields",
					"An embed must contain no more than 25 fields.",
					["embeds", index, "fields"]
				),
				characters
			};
		}

		for (let fieldIndex = 0; fieldIndex < embed.fields.length; fieldIndex += 1) {
			const field = embed.fields[fieldIndex];
			if (!isRecord(field)) {
				return {
					issue: issue(
						"response.invalid_embed_field",
						"Every embed field must be an object.",
						["embeds", index, "fields", fieldIndex]
					),
					characters
				};
			}

			const name = field.name;
			const value = field.value;

			if (
				typeof name !== "string" ||
				name.length > 256 ||
				typeof value !== "string" ||
				value.length > 1_024
			) {
				return {
					issue: issue(
						"response.invalid_embed_field",
						"Embed field names must fit 256 characters and values must fit 1,024 characters.",
						["embeds", index, "fields", fieldIndex]
					),
					characters
				};
			}

			characters += name.length + value.length;

			if (field.inline !== undefined && typeof field.inline !== "boolean") {
				return {
					issue: issue(
						"response.invalid_embed_field",
						"Embed field inline must be a boolean.",
						["embeds", index, "fields", fieldIndex, "inline"]
					),
					characters
				};
			}
		}
	}

	return { issue: null, characters };
}

/**
 * Creates an invalid render result.
 *
 * @param response The compiled response that failed.
 * @param guildId The guild whose response failed.
 * @param responseKey The response definition key.
 * @param code The stable diagnostic code.
 * @param message The dashboard-facing diagnostic message.
 * @param path The rendered body path containing the issue.
 * @returns An invalid render result.
 */
function invalidResult(
	response: CompiledResponse,
	guildId: Snowflake,
	responseKey: string,
	code: string,
	message: string,
	path?: readonly (number | string)[]
): ResponseInvalidResult {
	const diagnostic: ResponseDiagnostic = {
		guildId,
		responseKey,
		stage: "render",
		code,
		message,
		path,
		occurredAt: Date.now()
	};

	return { status: "invalid", type: response.type, diagnostic };
}

/**
 * Creates a rendered-body issue.
 *
 * @param code The stable issue code.
 * @param message The dashboard-facing issue message.
 * @param path The rendered body path containing the issue.
 * @returns The rendered-body issue.
 */
function issue(
	code: string,
	message: string,
	path?: readonly (number | string)[]
): ResponseBodyIssue {
	return { code, message, path };
}

/**
 * Checks whether a rendered response contains something Discord can display.
 *
 * @param body The normalized response body.
 * @returns Whether the response has visible content.
 */
function hasVisibleContent(body: Record<string, unknown>): boolean {
	if (isNonEmptyString(body.content)) return true;
	if (Array.isArray(body.embeds) && body.embeds.length > 0) return true;
	return Array.isArray(body.components) && body.components.length > 0;
}

/**
 * Removes an empty string property from an object.
 *
 * @param value The object to modify.
 * @param key The property to inspect.
 */
function removeEmptyString(value: Record<string, unknown>, key: string): void {
	if (typeof value[key] === "string" && value[key].trim().length === 0) delete value[key];
}

/**
 * Removes an empty array property from an object.
 *
 * @param value The object to modify.
 * @param key The property to inspect.
 */
function removeEmptyArray(value: Record<string, unknown>, key: string): void {
	if (Array.isArray(value[key]) && value[key].length === 0) delete value[key];
}

/**
 * Checks whether a value is a non-empty string.
 *
 * @param value The value to inspect.
 * @returns Whether the value contains visible text.
 */
function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Converts an interpolated response variable to text.
 *
 * @param value The response variable to stringify.
 * @returns The textual representation used by the template.
 */
function stringifyVariable(value: unknown): string {
	return value === null || value === undefined ? "" : String(value);
}

/** How far back a cut may move to land on a space instead of mid-word. */
const WORD_BREAK_REACH = 24;

/** How far back a cut checks for a mention, channel, or custom emoji it would split. */
const MARKUP_REACH = 48;

/**
 * Shortens text to at most `limit` characters, ending it with how much was left out, such as
 * "… (1204 more characters)". The cut moves back to a nearby space so words stay whole, and never
 * splits an emoji or a mention like `<@123>`. Text that already fits is returned as it is.
 *
 * Only text over the limit does any work, and that work looks at a few dozen characters around the
 * cut, so long values cost about the same as short ones.
 *
 * @param text The text to shorten.
 * @param limit The most characters the result may have.
 * @returns The text, shortened when it was over the limit.
 */
export function truncateText(text: string, limit: number): string {
	if (text.length <= limit) return text;

	// The note grows by a digit as more is cut, so the cut settles in a few passes.
	let cut = limit;
	for (let pass = 0; pass < 4; pass++) {
		const notice = truncationNotice(text.length - cut);
		if (notice.length >= limit) break;

		const room = limit - notice.length;
		if (cut <= room) return text.slice(0, cut) + notice;
		cut = findCut(text, room);
	}

	// The limit is too small to fit the note, so the text ends with an ellipsis alone.
	return `${text.slice(0, findCut(text, limit - 1, false))}…`;
}

/**
 * Describes how much text was cut.
 *
 * @param hidden The number of characters left out.
 * @returns The note added after the shortened text.
 */
function truncationNotice(hidden: number): string {
	return `… (${hidden} more ${hidden === 1 ? "character" : "characters"})`;
}

/**
 * Picks where to cut text so it is at most `max` characters, preferring a word break and never
 * splitting an emoji or a mention.
 *
 * @param text The text being shortened.
 * @param max The most characters to keep.
 * @param words Whether to move back to a space.
 * @returns The number of characters to keep.
 */
function findCut(text: string, max: number, words = true): number {
	let cut = max;

	// A cut between the halves of an emoji would leave a broken character.
	if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;

	// A cut inside <@123>, <#123>, or <:name:123> would leave raw markup behind.
	for (let index = cut - 1; index >= 0 && index >= cut - MARKUP_REACH; index--) {
		const code = text.charCodeAt(index);
		if (code === 62 /* > */) break;
		if (code === 60 /* < */) {
			const next = text.charCodeAt(index + 1);
			if (
				next === 64 /* @ */ ||
				next === 35 /* # */ ||
				next === 58 /* : */ ||
				next === 97 /* a */ ||
				next === 116 /* t */
			)
				cut = index;
			break;
		}
	}

	if (words) {
		for (let index = cut; index > 0 && index >= cut - WORD_BREAK_REACH; index--) {
			if (isWhitespace(text[index])) {
				cut = index;
				break;
			}
		}
	}

	while (cut > 0 && isWhitespace(text[cut - 1])) cut -= 1;
	return cut > 0 ? cut : max;
}

/**
 * Checks whether a UTF-16 code unit starts a two-unit character, such as most emoji.
 *
 * @param code The code unit.
 * @returns Whether it is a high surrogate.
 */
function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Applies compiled transformations to an interpolated string.
 *
 * @param value The string produced from the response variable.
 * @param transforms The transformations to apply in order.
 * @returns The transformed string.
 */
function transformString(value: string, transforms: readonly StringTransform[]): string {
	for (const transform of transforms) {
		switch (transform) {
			case StringTransform.Lower:
				value = value.toLowerCase();
				break;

			case StringTransform.Upper:
				value = value.toUpperCase();
				break;

			case StringTransform.Capitalize:
				value = value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1);
				break;
		}
	}

	return value;
}

/**
 * Checks whether a value can be accessed as a string-keyed object.
 *
 * @param value The value to inspect.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks whether an object is intended to be a structural conditional.
 *
 * @param value The template object to inspect.
 * @returns Whether the object contains any structural conditional property.
 */
function isConditionalCandidate(value: Record<string, unknown>): boolean {
	return "$if" in value || "$then" in value || "$else" in value;
}

/**
 * Checks whether an object is intended to be a structural loop.
 *
 * @param value The template object to inspect.
 * @returns Whether the object contains any structural loop property.
 */
function isLoopCandidate(value: Record<string, unknown>): boolean {
	return "$each" in value || "$as" in value || "$template" in value || "$separator" in value;
}

/**
 * Gets the broad JSON type of a structural conditional branch.
 *
 * @param value The branch value to inspect.
 * @returns The branch's broad JSON type.
 */
function templateValueKind(value: ResponseTemplateValue | undefined, depth = 0): string {
	if (Array.isArray(value)) return "array";
	if (value === null) return "null";
	// Deeper templates are refused when they're compiled, so this needn't look further.
	if (depth > 64) return typeof value;

	if (isRecord(value) && isConditionalCandidate(value) && "$then" in value) {
		const truthyKind = templateValueKind(value.$then as ResponseTemplateValue, depth + 1);
		if (!("$else" in value)) return truthyKind;

		const falsyKind = templateValueKind(value.$else as ResponseTemplateValue, depth + 1);
		return truthyKind === falsyKind ? truthyKind : "conditional";
	}

	// A repeat of text renders text, so it can be another repeat's text.
	if (
		isRecord(value) &&
		isLoopCandidate(value) &&
		templateValueKind(value.$template as ResponseTemplateValue, depth + 1) === "string"
	)
		return "string";

	return typeof value;
}

/**
 * Checks whether a string is a supported response-variable name.
 *
 * @param value The possible variable name.
 * @returns Whether the name contains only supported characters.
 */
function isVariableName(value: string): boolean {
	if (!value) return false;

	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		const valid =
			(code >= 48 && code <= 57) ||
			(code >= 65 && code <= 90) ||
			code === 46 ||
			code === 95 ||
			(code >= 97 && code <= 122);

		if (!valid) return false;
	}

	return true;
}

/**
 * Checks whether a value is a supported structural-loop alias.
 *
 * @param value The possible alias.
 * @returns Whether the alias is a simple identifier.
 */
function isLoopAlias(value: string): boolean {
	if (!value) return false;

	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		const valid =
			(code >= 65 && code <= 90) ||
			code === 95 ||
			(code >= 97 && code <= 122) ||
			(index > 0 && code >= 48 && code <= 57);

		if (!valid) return false;
	}

	return true;
}

/**
 * Checks whether a character is template-token whitespace.
 *
 * @param value The character to inspect.
 * @returns Whether the character is whitespace.
 */
function isWhitespace(value: string | undefined): boolean {
	return value === " " || value === "\n" || value === "\r" || value === "\t";
}

/**
 * Recursively freezes a compiled static response result.
 *
 * @param value The value to freeze.
 * @returns The same deeply frozen value.
 */
function deepFreeze<Value>(value: Value): Value {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}

	return value;
}
