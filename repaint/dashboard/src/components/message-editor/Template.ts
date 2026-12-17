import type { ResponseVariableDefinitions } from "@repaint/responses";

/**
 * A message template: plain JSON with Repaint's `$if` and `$each` markers. Values are unknown and
 * narrowed where they're read. Every change returns a new template, so undo can keep old ones.
 */
export type Template = Record<string, unknown>;

/** Where a value sits in a template, such as ["embeds", 0, "title"]. */
export type TemplatePath = readonly (string | number)[];

/**
 * Discord's limits for a message, in characters unless named otherwise.
 */
export const Limits = {
	content: 2_000,
	embeds: 10,
	title: 256,
	description: 4_096,
	fields: 25,
	fieldName: 256,
	fieldValue: 1_024,
	author: 256,
	footer: 2_048,
	/** All the text in all of a message's embeds together. */
	embedTotal: 6_000
} as const;

/** The flag that turns a message into Discord's newer component layout. */
export const BLOCKS_FLAG = 32_768;

export function isObject(value: unknown): value is Template {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether a value is one of Repaint's conditions or repeats, which the canvas leaves to Raw.
 */
export function isLogic(value: unknown): boolean {
	return isObject(value) && ("$if" in value || "$each" in value || "$template" in value);
}

export function getAt(root: unknown, path: TemplatePath): unknown {
	let value = root;

	for (const key of path) {
		if (value === null || typeof value !== "object" || !Object.hasOwn(value, key))
			return undefined;
		value = (value as Record<string | number, unknown>)[key];
	}

	return value;
}

/**
 * Returns a copy with the value at the path replaced, creating missing objects on the way. An
 * undefined value removes the key instead.
 */
export function setAt(root: unknown, path: TemplatePath, value: unknown): unknown {
	if (!path.length) return value;

	const [key, ...rest] = path as [string | number, ...TemplatePath];

	// A number key into nothing starts a list, such as the first field of a new embed.
	if (Array.isArray(root) || (typeof key === "number" && !isObject(root))) {
		const copy = Array.isArray(root) ? [...root] : [];

		if (value === undefined && !rest.length) copy.splice(Number(key), 1);
		else copy[Number(key)] = setAt(copy[Number(key)], rest, value);

		return copy;
	}

	const copy: Template = isObject(root) ? { ...root } : {};

	if (value === undefined && !rest.length) delete copy[key];
	else copy[key] = setAt(copy[key], rest, value);

	return copy;
}

/**
 * Sets a text field the way a person clearing it expects: an empty value removes the key, and an
 * object such as an author or footer goes too once nothing is left in it.
 */
export function setText(root: Template, path: TemplatePath, value: string): Template {
	let next = setAt(root, path, value === "" ? undefined : value) as Template;

	for (let depth = path.length - 1; depth > 0; depth--) {
		const parentPath = path.slice(0, depth);
		const parent = getAt(next, parentPath);

		// Embeds, fields, and a condition's or repeat's part stay even when empty; their own
		// remove button takes them away.
		const key = path[depth - 1];

		if (
			!isObject(parent) ||
			Object.keys(parent).length ||
			typeof key === "number" ||
			String(key).startsWith("$")
		)
			break;
		next = setAt(next, parentPath, undefined) as Template;
	}

	return next;
}

/**
 * Moves an array entry from one position to another.
 */
export function moveAt(root: Template, listPath: TemplatePath, from: number, to: number): Template {
	const list = getAt(root, listPath);

	if (!Array.isArray(list) || to < 0 || to >= list.length) return root;

	const copy = [...list];
	const [entry] = copy.splice(from, 1);

	copy.splice(to, 0, entry);

	return setAt(root, listPath, copy) as Template;
}

/**
 * The text in a template's embeds that counts toward Discord's 6,000-character total, before
 * variables are filled in.
 */
export function countEmbedText(template: Template): number {
	const embeds = Array.isArray(template.embeds) ? template.embeds : [];
	let total = 0;
	const add = (value: unknown) => {
		if (typeof value === "string") total += value.length;
	};

	for (const embed of embeds) {
		if (!isObject(embed)) continue;

		add(embed.title);
		add(embed.description);
		add(getAt(embed, ["author", "name"]));
		add(getAt(embed, ["footer", "text"]));

		for (const field of Array.isArray(embed.fields) ? embed.fields : []) {
			add(getAt(field, ["name"]));
			add(getAt(field, ["value"]));
		}
	}

	return total;
}

export function colorToHex(value: unknown): string | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff
		? `#${value.toString(16).padStart(6, "0")}`
		: null;
}

export function hexToColor(value: string): number | null {
	return /^#[\da-f]{6}$/i.test(value) ? Number.parseInt(value.slice(1), 16) : null;
}

/**
 * Each variable's example, as the preview starts with.
 */
export function exampleValues(variables: ResponseVariableDefinitions): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(variables).map(([name, definition]) => [name, definition.example])
	);
}

/**
 * Says where a problem is in words, such as "Embed 1 › Field 2 › Name".
 */
export function describePath(path: TemplatePath): string {
	const names: Record<string, string> = {
		content: "Text",
		embeds: "Embed",
		fields: "Field",
		components: "Component",
		icon_url: "Icon",
		url: "Link",
		text: "Text",
		allowed_mentions: "Pings"
	};
	const parts: string[] = [];

	for (const key of path) {
		if (typeof key === "number") {
			if (parts.length) parts[parts.length - 1] += ` ${key + 1}`;
		} else if (!key.startsWith("$"))
			parts.push(
				names[key] ?? key.charAt(0).toUpperCase() + key.slice(1).replaceAll("_", " ")
			);
	}

	return parts.join(" › ");
}

/**
 * What a value is, telling Repaint's repeats and conditions apart from plain objects.
 */
export function logicKind(value: unknown): "loop" | "condition" | "null" | "array" | (string & {}) {
	if (isObject(value) && ("$each" in value || "$template" in value)) return "loop";
	if (isObject(value) && ("$if" in value || "$then" in value)) return "condition";
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";

	return typeof value;
}

/**
 * The variables a value can use: the message's own, plus the item variables of every repeat it
 * sits inside, such as `item.name`.
 */
export function variablesInScope(
	template: unknown,
	definitions: ResponseVariableDefinitions,
	path: TemplatePath
): ResponseVariableDefinitions {
	const variables: Record<string, ResponseVariableDefinitions[string]> = { ...definitions };
	let value = template;

	for (const key of path) {
		if (isObject(value) && logicKind(value) === "loop" && key === "$template") {
			// An item's own lists are in scope too, so a repeat can sit inside another.
			const definition = variables[String(value.$each)];
			const items = definition && "items" in definition ? definition.items : undefined;

			for (const [name, item] of Object.entries(items ?? {}))
				variables[`${String(value.$as)}.${name}`] = item;
		}
		value = getAt(value, [key]);
	}

	return variables;
}

/**
 * The lists a part can repeat over. Inside a repeat, only the items' own lists can be repeated,
 * as the compiler allows, so a whole list isn't repeated again for every item.
 */
export function listsInScope(
	template: unknown,
	definitions: ResponseVariableDefinitions,
	path: TemplatePath
): string[] {
	const scope = variablesInScope(template, definitions, path);
	const isInsideRepeat = path.some(
		(key, index) =>
			key === "$template" && logicKind(getAt(template, path.slice(0, index))) === "loop"
	);

	return Object.keys(scope).filter(
		name =>
			scope[name]!.type === "collection" &&
			!(isInsideRepeat && Object.hasOwn(definitions, name))
	);
}

/**
 * Says what's left to fill in when a problem is only an empty spot someone hasn't got to yet, such
 * as a new condition, so it reads as unfinished rather than as a mistake.
 */
export function unfinishedPart(template: unknown, path: readonly (string | number)[]): string {
	if (!path.length) return "";

	const value = getAt(template, path);

	if (value !== undefined && value !== "") return "";

	const where = describePath(path) || "The message";
	const key = path.at(-1);

	return key === "$if"
		? `${where} still needs its condition`
		: key === "$each"
			? `${where} still needs a list to repeat`
			: key === "$as"
				? `${where} still needs a name for each item`
				: `${where} isn't filled in yet`;
}

/** Whether a path starts with another, such as a problem's path sitting inside a part's. */
export function isWithin(
	path: readonly (string | number)[],
	prefix: readonly (string | number)[]
): boolean {
	return prefix.length <= path.length && prefix.every((key, index) => path[index] === key);
}

/**
 * Says what's wrong with a part in its own settings, where the part is already known: an empty
 * spot says what to fill in, anything else keeps the compiler's message.
 */
export function partProblemMessage(
	template: unknown,
	path: readonly (string | number)[],
	message: string
): string {
	const value = getAt(template, path);

	if (value !== undefined && value !== "") return message;

	switch (path.at(-1)) {
		case "$if":
			return "Write when it shows, or pick Always.";
		case "$each":
			return "Pick a list to repeat.";
		case "$as":
			return "Name each item.";
		default:
			return "Fill this in.";
	}
}
