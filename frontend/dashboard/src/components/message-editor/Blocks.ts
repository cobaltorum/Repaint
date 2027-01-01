import {
	BLOCKS_FLAG,
	getAt as get,
	isObject,
	logicKind as kind,
	type Template as TemplateObject,
	type TemplatePath
} from "./Template";

/**
 * Discord's message components: their names, where each can go, and how new ones start. Layout
 * rules are checked again when the template renders.
 */

/** The display name of each component type. */
export const COMPONENT_NAMES: Readonly<Record<number, string>> = {
	1: "Action row",
	2: "Button",
	3: "String select",
	5: "User select",
	6: "Role select",
	7: "Mentionable select",
	8: "Channel select",
	9: "Section",
	10: "Text display",
	11: "Thumbnail",
	12: "Media gallery",
	13: "File",
	14: "Separator",
	17: "Container"
};

/** Components that sit inside an action row. */
export const ROW_TYPES: readonly number[] = [2, 3, 5, 6, 7, 8];

/** Components that sit directly in a message or container in the advanced layout. */
export const CONTENT_TYPES: readonly number[] = [1, 9, 10, 12, 13, 14];

/**
 * Looks through a condition or repeat to what it shows. Anything else, including text and lists,
 * comes back as it is.
 *
 * @param value A value, possibly a condition or repeat.
 * @returns The value inside a condition's `$then` or a repeat's `$template`, or the value itself.
 */
export function unwrap(value: unknown): unknown {
	if (value === null || value === undefined) return value;
	const wrapper = value as TemplateObject;
	return wrapper.$then || wrapper.$template || value;
}

/**
 * Reads the component type of a value, looking through a condition or repeat.
 *
 * @param value A component, possibly wrapped.
 * @returns Its `type`, or undefined when it has none.
 */
export function unwrappedType(value: unknown): unknown {
	const inner = unwrap(value);
	return isObject(inner) ? inner.type : undefined;
}

/**
 * Counts the components a value can produce. A condition counts its larger branch, and a repeat
 * counts its template once.
 *
 * @param value A component, list of components, or wrapper.
 * @returns The number of components.
 */
export function countComponents(value: unknown): number {
	if (Array.isArray(value)) return value.reduce<number>((n, v) => n + countComponents(v), 0);
	if (!isObject(value)) return 0;
	if (value.$then) return Math.max(countComponents(value.$then), countComponents(value.$else));
	if (value.$template) return countComponents(value.$template);
	return (
		(typeof value.type === "number" ? 1 : 0) +
		countComponents(value.components) +
		countComponents(value.accessory)
	);
}

/**
 * Lists the component types that can be added inside a parent.
 *
 * @param parent The parent component, or nothing for the message itself.
 * @param v2 Whether the message uses the advanced layout.
 * @returns The allowed types.
 */
export function componentChoices(parent: unknown, v2: boolean): readonly number[] {
	const container = unwrap(parent);
	if (!container) return v2 ? [...CONTENT_TYPES, 17] : [1, 9, 10, 12, 13, 14, 17];
	// Text, lists, and other values can't hold components.
	if (!isObject(container)) return [];
	if (container.type === 17) return CONTENT_TYPES;
	if (container.type === 9) return [10];
	if (container.type === 1) {
		const children = Array.isArray(container.components) ? container.components : [];
		if (!children.length) return ROW_TYPES;
		return children.every(child => unwrappedType(child) === 2) ? [2] : [];
	}
	return [];
}

/**
 * Creates a component with its starting values, giving it an ID no other component in the
 * template uses.
 *
 * @param type The component type.
 * @param root The template, to keep IDs unique.
 * @returns The new component.
 */
export function createComponent(type: number, root: unknown = {}): TemplateObject {
	const ids = new Set<unknown>();
	const visit = (value: unknown): void => {
		if (value && typeof value === "object") {
			const id = (value as TemplateObject).custom_id;
			if (id) ids.add(id);
			Object.values(value).forEach(visit);
		}
	};
	visit(root);
	let id = "action",
		i = 1;

	while (ids.has(id)) id = `action_${i++}`;
	const templates: Record<number, TemplateObject> = {
		1: { type: 1, components: [] },
		2: { type: 2, style: 1, label: "Button", custom_id: id },
		3: { type: 3, custom_id: id, options: [{ label: "Option", value: "option" }] },
		5: { type: 5, custom_id: id },
		6: { type: 6, custom_id: id },
		7: { type: 7, custom_id: id },
		8: { type: 8, custom_id: id },
		9: {
			type: 9,
			components: [{ type: 10, content: "Text" }],
			accessory: { type: 11, media: { url: "" } }
		},
		10: { type: 10, content: "Text" },
		11: { type: 11, media: { url: "" } },
		12: { type: 12, items: [{ media: { url: "" } }] },
		13: { type: 13, file: { url: "attachment://filename.png" } },
		14: { type: 14, divider: true, spacing: 1 },
		17: { type: 17, components: [] }
	};
	return structuredClone(templates[type]!);
}

/**
 * The parts people add to a message, named for what they do rather than Discord's component
 * names, and the conversions between the classic and advanced (Blocks) layouts.
 */

/** A part in the add menu. */
export interface BlockKindInfo {
	/** What the menu calls it. */
	readonly label: string;
	/** What it's for, shown under the label. */
	readonly description: string;
	/** The icon's name in the editor's icon set. */
	readonly icon: string;
	/** Whether it needs the advanced layout; adding one to a classic message switches it. */
	readonly blocksOnly: boolean;
}

/** Every part in the add menu, in the order it lists them. */
export const BLOCK_CATALOG = {
	text_display: {
		label: "Text Display",
		description: "Text with formatting and variables.",
		icon: "text",
		blocksOnly: true
	},
	section: {
		label: "Section",
		description: "Up to three Text Displays with a Thumbnail or Button beside them.",
		icon: "section",
		blocksOnly: true
	},
	media_gallery: {
		label: "Media Gallery",
		description: "Up to ten images or videos in a grid.",
		icon: "gallery",
		blocksOnly: true
	},
	container: {
		label: "Container",
		description: "Groups components in a card with an accent colour.",
		icon: "box",
		blocksOnly: true
	},
	separator: {
		label: "Separator",
		description: "A line or a gap between components.",
		icon: "divider",
		blocksOnly: true
	},
	file: {
		label: "File",
		description: "Shows a file Repaint sends with this message.",
		icon: "file",
		blocksOnly: true
	},
	embed: {
		label: "Embed",
		description: "A card with a title, text, fields, and images.",
		icon: "embed",
		blocksOnly: false
	},
	button: {
		label: "Button",
		description: "An Action Row of buttons, up to five.",
		icon: "buttons",
		blocksOnly: false
	},
	string_select: {
		label: "String Select",
		description: "A menu of options, in its own Action Row. It can become any other select.",
		icon: "dropdown",
		blocksOnly: false
	}
} as const satisfies Record<string, BlockKindInfo>;

/** A part people can add. */
export type BlockKind = keyof typeof BLOCK_CATALOG;

/** One entry in the add menu. */
export interface BlockChoice {
	/** The part. */
	readonly kind: BlockKind;
	/** Whether adding it switches a classic message to the advanced layout. */
	readonly switches: boolean;
	/** Why it can't be added here, or empty when it can. */
	readonly disabled: string;
}

/** The result of switching layouts. */
export interface LayoutSwitch {
	/** The converted template. */
	readonly template: TemplateObject;
	/** Descriptions of what couldn't come along, such as "2 dividers". */
	readonly dropped: readonly string[];
}

/**
 * Checks whether a template uses the advanced layout.
 *
 * @param template The template.
 * @returns Whether its Components V2 flag is set.
 */
export function isBlocks(template: TemplateObject): boolean {
	return Boolean(Number(template.flags || 0) & BLOCKS_FLAG);
}

/**
 * Lists what can be added to a list, with a reason for anything that can't go there.
 *
 * @param template The template.
 * @param target The list the part would be added to.
 * @param files The file names Repaint sends with the message.
 * @returns The choices.
 */
export function blockChoices(
	template: TemplateObject,
	target: TemplatePath,
	files: readonly string[]
): BlockChoice[] {
	const blocks = isBlocks(template),
		inBox = target.length > 1 && unwrappedType(get(template, target.slice(0, -1))) === 17,
		total = countComponents(template.components),
		rows = Array.isArray(template.components) ? template.components.length : 0,
		embeds = Array.isArray(template.embeds) ? template.embeds.length : 0;
	const kinds: BlockKind[] = blocks
		? [
				"text_display",
				"section",
				"media_gallery",
				"container",
				"separator",
				"file",
				"button",
				"string_select"
			]
		: [
				"embed",
				"button",
				"string_select",
				"text_display",
				"section",
				"media_gallery",
				"container",
				"separator",
				"file"
			];
	return kinds
		.filter(entry => !(inBox && entry === "container"))
		.map(entry => {
			const switches = !blocks && BLOCK_CATALOG[entry].blocksOnly;
			let disabled = "";
			if (entry === "file" && !files.length) disabled = "This message sends no files.";
			else if (entry === "embed" && embeds >= 10) disabled = "Discord allows 10 embeds.";
			else if (!blocks && (entry === "button" || entry === "string_select") && rows >= 5)
				disabled = "Classic messages fit 5 Action Rows.";
			else if (blocks && total + countComponents(createBlock(entry, template, files)) > 40)
				disabled = "Discord allows 40 components per message.";
			return { kind: entry, switches, disabled };
		});
}

/**
 * Creates a part with sensible starting values.
 *
 * @param block The part.
 * @param template The template it joins, used to keep button and dropdown IDs unique.
 * @param files The file names Repaint sends with the message.
 * @returns The part.
 */
export function createBlock(
	block: BlockKind,
	template: TemplateObject,
	files: readonly string[] = []
): TemplateObject {
	switch (block) {
		case "text_display":
			return { type: 10, content: "New text" };
		case "section":
			return {
				type: 9,
				components: [{ type: 10, content: "New text" }],
				accessory: { type: 11, media: { url: "" } }
			};
		case "media_gallery":
			return { type: 12, items: [{ media: { url: "" } }] };
		case "container":
			return { type: 17, components: [{ type: 10, content: "New text" }] };
		case "separator":
			return { type: 14, divider: true, spacing: 1 };
		case "file":
			return { type: 13, file: { url: `attachment://${files[0] ?? "file.txt"}` } };
		case "button":
			return { type: 1, components: [createComponent(2, template)] };
		case "string_select":
			return {
				type: 1,
				components: [
					{
						...createComponent(3, template),
						placeholder: "Choose an option",
						options: [{ label: "Option 1", value: "option-1" }]
					}
				]
			};
		case "embed":
			return { title: "New embed", description: "", color: 0x5865f2 };
	}
}

/**
 * Copies a part with fresh button and dropdown IDs, dropping numeric IDs so the copy doesn't
 * clash with the original.
 *
 * @param value The part.
 * @param template The template it's added to.
 * @returns The copy.
 */
export function copyBlock(value: unknown, template: TemplateObject): unknown {
	// IDs handed out during this copy are reserved alongside the template's own.
	const pool = { template, reserved: [] as TemplateObject[] };
	const visit = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(visit);
		if (!isObject(node)) return node;
		const next: TemplateObject = {};
		for (const [key, child] of Object.entries(node)) {
			if (key === "id" && typeof child === "number") continue;
			if (key === "custom_id" && typeof child === "string" && !child.includes("${")) {
				const id = createComponent(2, pool).custom_id;
				pool.reserved.push({ custom_id: id });
				next[key] = id;
			} else next[key] = visit(child);
		}
		return next;
	};
	return visit(structuredClone(value));
}

/**
 * Makes an option value from its label, such as "Bug report" becoming "bug-report".
 *
 * @param label The option's label.
 * @returns The value.
 */
export function slug(label: unknown): string {
	return (
		String(label)
			.normalize("NFKD")
			.replace(/[̀-ͯ]/g, "")
			.toLowerCase()
			.replace(/\$\{([^}]*)\}/g, "$1")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 100) || "option"
	);
}

/** Counts things a layout switch can't carry over, for the notice shown afterwards. */
class DropCounter {
	private readonly _counts = new Map<
		string,
		[singular: string, plural: string, count: number]
	>();

	/**
	 * Notes one thing that was left out.
	 *
	 * @param singular Its name when there's one.
	 * @param plural Its name when there are several.
	 */
	public add(singular: string, plural: string): void {
		const entry = this._counts.get(singular) ?? [singular, plural, 0];
		entry[2]++;
		this._counts.set(singular, entry);
	}

	/**
	 * Describes everything left out.
	 *
	 * @returns Phrases such as "1 divider" or "3 fields that use logic".
	 */
	public list(): string[] {
		return [...this._counts.values()].map(([singular, plural, count]) =>
			count === 1 ? `1 ${singular}` : `${count} ${plural}`
		);
	}
}

/**
 * Keeps a condition or repeat around a converted part.
 *
 * @param value The part, possibly wrapped.
 * @param convert Converts the part itself, or returns null when it can't.
 * @returns The converted part, still wrapped, or null.
 */
function wrapped(
	value: unknown,
	convert: (value: TemplateObject) => TemplateObject | null
): TemplateObject | null {
	const valueKind = kind(value);
	if (isObject(value) && (valueKind === "condition" || valueKind === "loop")) {
		const key = valueKind === "condition" ? "$then" : "$template",
			inner = wrapped(value[key], convert);
		if (inner === null) return null;
		const next: TemplateObject = { ...value, [key]: inner };
		if (valueKind === "condition" && Object.hasOwn(value, "$else")) {
			const otherwise = wrapped(value.$else, convert);
			if (otherwise === null) delete next.$else;
			else next.$else = otherwise;
		}
		return next;
	}
	return isObject(value) ? convert(value) : null;
}

/**
 * Reads a string property of a nested object, such as an embed's author name.
 *
 * @param value The parent value.
 * @param parent The nested object's key.
 * @param key The string's key.
 * @returns The string, or undefined when it isn't one.
 */
function nestedString(value: TemplateObject, parent: string, key: string): string | undefined {
	const nested = value[parent];
	return isObject(nested) && typeof nested[key] === "string" ? nested[key] : undefined;
}

/**
 * Turns an embed into a box with the same text, colour, and images.
 *
 * @param embed The embed.
 * @param drops Notes what can't come along.
 * @returns The box.
 */
function embedToBox(embed: TemplateObject, drops: DropCounter): TemplateObject {
	const parts: unknown[] = [];
	const author = nestedString(embed, "author", "name");
	if (author) parts.push(`-# ${author}`);
	if (typeof embed.title === "string" && embed.title)
		parts.push(
			typeof embed.url === "string" && embed.url
				? `### [${embed.title}](${embed.url})`
				: `### ${embed.title}`
		);
	else if (embed.title !== undefined && typeof embed.title !== "string") parts.push(embed.title);
	if (embed.description !== undefined && embed.description !== "") parts.push(embed.description);
	if (Array.isArray(embed.fields))
		for (const field of embed.fields) {
			if (
				isObject(field) &&
				typeof field.name === "string" &&
				typeof field.value === "string"
			)
				parts.push(`**${field.name}**\n${field.value}`);
			else drops.add("field that uses logic", "fields that use logic");
		}
	else if (embed.fields !== undefined)
		drops.add("field list that uses logic", "field lists that use logic");
	const footer = nestedString(embed, "footer", "text");
	if (footer) parts.push(`-# ${footer}`);
	if (embed.timestamp) drops.add("embed timestamp", "embed timestamps");

	const texts: TemplateObject[] = parts.every(part => typeof part === "string")
		? parts.length
			? [{ type: 10, content: parts.join("\n") }]
			: []
		: parts.map(content => ({ type: 10, content }));
	const components: TemplateObject[] = [];
	const thumbnail = nestedString(embed, "thumbnail", "url");
	if (thumbnail && texts.length)
		components.push(
			{
				type: 9,
				components: texts.slice(0, 3),
				accessory: { type: 11, media: { url: thumbnail } }
			},
			...texts.slice(3)
		);
	else components.push(...texts);
	const image = nestedString(embed, "image", "url");
	if (image) components.push({ type: 12, items: [{ media: { url: image } }] });
	if (!components.length) components.push({ type: 10, content: "Empty container" });
	return {
		type: 17,
		...(typeof embed.color === "number" ? { accent_color: embed.color } : {}),
		components
	};
}

/**
 * Switches a classic message to the advanced layout: its text becomes a text block and each embed
 * a box.
 *
 * @param template The classic template.
 * @returns The new template and what couldn't come along.
 */
export function toBlocks(template: TemplateObject): LayoutSwitch {
	const drops = new DropCounter(),
		next = structuredClone(template),
		blocks: unknown[] = [];
	if (typeof next.content === "string" ? next.content.trim() : next.content !== undefined)
		blocks.push({ type: 10, content: next.content });
	if (Array.isArray(next.embeds))
		for (const embed of next.embeds) {
			const converted = wrapped(embed, value => embedToBox(value, drops));
			if (converted === null) drops.add("embed made by logic", "embeds made by logic");
			else blocks.push(converted);
		}
	else if (next.embeds !== undefined)
		drops.add("embed list made by logic", "embed lists made by logic");
	if (Array.isArray(next.components)) blocks.push(...next.components);
	else if (next.components !== undefined) blocks.push(next.components);
	delete next.content;
	delete next.embeds;
	next.components = blocks;
	next.flags = (Number(next.flags || 0) | BLOCKS_FLAG) & ~4;
	return { template: next, dropped: drops.list() };
}

/**
 * Collects a block's text and images into an embed.
 *
 * @param value The block.
 * @param embed The embed being built.
 * @param rows Button and dropdown rows found along the way.
 * @param drops Notes what can't come along.
 * @param text The embed's paragraphs so far.
 */
function intoEmbed(
	value: TemplateObject,
	embed: TemplateObject,
	rows: unknown[],
	drops: DropCounter,
	text: unknown[]
): void {
	switch (value.type) {
		case 10:
			if (typeof value.content === "string") text.push(value.content);
			else drops.add("Text Display that uses logic", "Text Displays that use logic");
			return;
		case 9: {
			for (const child of Array.isArray(value.components) ? value.components : [])
				if (isObject(child)) intoEmbed(child, embed, rows, drops, text);
			const accessory = isObject(value.accessory) ? value.accessory : undefined;
			if (accessory?.type === 11 && !embed.thumbnail)
				embed.thumbnail = {
					url: (isObject(accessory.media) ? accessory.media.url : undefined) ?? ""
				};
			else if (accessory?.type === 2) rows.push({ type: 1, components: [accessory] });
			else if (accessory) drops.add("Thumbnail", "Thumbnails");
			return;
		}
		case 12: {
			const items = Array.isArray(value.items) ? value.items : [];
			const first: unknown = items[0];
			if (isObject(first) && isObject(first.media) && !embed.image) {
				embed.image = { url: first.media.url };
				if (items.length > 1)
					drops.add("extra Media Gallery item", "extra Media Gallery items");
			} else drops.add("Media Gallery", "Media Galleries");
			return;
		}
		case 1:
			rows.push(value);
			return;
		case 14:
			return;
		case 13:
			drops.add("File", "Files");
			return;
		default:
			drops.add("unsupported component", "unsupported components");
	}
}

/**
 * Switches an advanced-layout message to classic: top-level text becomes the message text, boxes
 * become embeds, and rows stay rows.
 *
 * @param template The advanced-layout template.
 * @returns The new template and what couldn't come along.
 */
export function toClassic(template: TemplateObject): LayoutSwitch {
	const drops = new DropCounter(),
		next = structuredClone(template),
		content: unknown[] = [],
		embeds: unknown[] = [],
		rows: unknown[] = [];
	const boxToEmbed = (box: TemplateObject): TemplateObject => {
		const embed: TemplateObject = {},
			text: unknown[] = [];
		for (const child of Array.isArray(box.components) ? box.components : [])
			if (isObject(child)) intoEmbed(child, embed, rows, drops, text);
		if (text.length) embed.description = text.join("\n\n");
		if (typeof box.accent_color === "number") embed.color = box.accent_color;
		return embed;
	};

	for (const entry of Array.isArray(next.components) ? next.components : []) {
		const entryKind = kind(entry);
		if (entryKind === "condition" || entryKind === "loop") {
			const converted = wrapped(entry, value =>
				value.type === 1 ? value : value.type === 17 ? boxToEmbed(value) : null
			);
			if (converted === null)
				drops.add("component that uses logic", "components that use logic");
			else if (unwrappedType(entry) === 1) rows.push(converted);
			else embeds.push(converted);
			continue;
		}
		if (!isObject(entry)) continue;
		if (entry.type === 1) rows.push(entry);
		else if (entry.type === 10) {
			if (typeof entry.content === "string") content.push(entry.content);
			else drops.add("Text Display that uses logic", "Text Displays that use logic");
		} else if (entry.type === 17) embeds.push(boxToEmbed(entry));
		else if (entry.type === 9) {
			const text: unknown[] = [];
			intoEmbed(entry, {}, rows, drops, text);
			content.push(...text);
			if (isObject(entry.accessory) && entry.accessory.type === 11)
				drops.add("Thumbnail", "Thumbnails");
		} else if (entry.type === 12) {
			const embed: TemplateObject = {};
			intoEmbed(entry, embed, rows, drops, []);
			embeds.push(embed);
		} else if (entry.type === 14) drops.add("Separator", "Separators");
		else if (entry.type === 13) drops.add("File", "Files");
		else drops.add("unsupported component", "unsupported components");
	}
	if (embeds.length > 10) drops.add("embed over the limit", "embeds over the limit");
	if (rows.length > 5) drops.add("Action Row over the limit", "Action Rows over the limit");
	next.content = content.join("\n\n");
	next.embeds = embeds.slice(0, 10);
	next.components = rows.slice(0, 5);
	next.flags = Number(next.flags || 0) & ~BLOCKS_FLAG;
	return { template: next, dropped: drops.list() };
}
