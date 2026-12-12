import { ButtonStyle, ChannelType, ComponentType, MessageFlags } from "@discordjs/core";

/**
 * A component constraint failure found after template expressions are rendered.
 */
export interface ComponentIssue {
	/** The diagnostic category. */
	readonly code: string;

	/** A description of the failed constraint. */
	readonly message: string;

	/** The location in the rendered response body. */
	readonly path: ComponentPath;
}

/**
 * The location of a component or field in the rendered response body.
 */
type ComponentPath = readonly (string | number)[];

/**
 * The rendered select menu and its validated selection bounds.
 */
interface SelectInspectionData {
	/** The rendered select menu. */
	readonly component: Record<string, unknown>;

	/** The select menu's location. */
	readonly path: ComponentPath;

	/** The minimum selection count. */
	readonly minimum: number;

	/** The maximum selection count. */
	readonly maximum: number;
}

/**
 * Select menus supported in message action rows.
 */
const SelectTypes: readonly number[] = [
	ComponentType.StringSelect,
	ComponentType.UserSelect,
	ComponentType.RoleSelect,
	ComponentType.MentionableSelect,
	ComponentType.ChannelSelect
];

/**
 * Component types accepted inside an action row.
 */
const ActionRowTypes: readonly number[] = [ComponentType.Button, ...SelectTypes];

/**
 * Component types accepted inside a V2 container.
 */
const ContainerTypes: readonly number[] = [
	ComponentType.ActionRow,
	ComponentType.Section,
	ComponentType.TextDisplay,
	ComponentType.MediaGallery,
	ComponentType.File,
	ComponentType.Separator
];

/**
 * Component types accepted at the root of a V2 message.
 */
const MessageTypes: readonly number[] = [...ContainerTypes, ComponentType.Container];

/**
 * Component types accepted in a legacy message.
 */
const LegacyTypes: readonly number[] = [ComponentType.ActionRow];

/**
 * Sections contain text displays and one button or thumbnail accessory.
 */
const SectionTypes: readonly number[] = [ComponentType.TextDisplay];

/**
 * Component types accepted as section accessories.
 */
const AccessoryTypes: readonly number[] = [ComponentType.Button, ComponentType.Thumbnail];

/**
 * Default value types accepted by each automatically populated select menu.
 */
const SelectDefaultTypes: Readonly<Record<number, readonly string[]>> = {
	[ComponentType.UserSelect]: ["user"],
	[ComponentType.RoleSelect]: ["role"],
	[ComponentType.MentionableSelect]: ["user", "role"],
	[ComponentType.ChannelSelect]: ["channel"]
};

/**
 * Channel types supported by channel select menus.
 */
const SelectChannelTypes: readonly number[] = [
	ChannelType.GuildText,
	ChannelType.GuildVoice,
	ChannelType.GuildCategory,
	ChannelType.GuildAnnouncement,
	ChannelType.AnnouncementThread,
	ChannelType.PublicThread,
	ChannelType.PrivateThread,
	ChannelType.GuildStageVoice,
	ChannelType.GuildForum,
	ChannelType.GuildMedia
];

/**
 * Checks rendered message component placement, fields, identifiers, and legacy/V2 budgets.
 * Unknown fields are retained; modal-only and unsupported component types are rejected.
 *
 * @param body The normalized response body.
 * @returns The first constraint failure, or null when the components are valid.
 */
export function inspectMessageComponents(body: Record<string, unknown>): ComponentIssue | null {
	const isV2 =
		typeof body.flags === "number" && (body.flags & MessageFlags.IsComponentsV2) !== 0;

	if (isV2 && (body.content !== undefined || (Array.isArray(body.embeds) && body.embeds.length)))
		return createIssue(
			"Components V2 uses text displays and containers instead of content and embeds.",
			["components"]
		);

	if (body.components === undefined) return null;

	if (!Array.isArray(body.components))
		return createIssue("Response components must be an array.", ["components"]);

	if (!isV2 && body.components.length > 5)
		return createIssue("A legacy message allows at most 5 action rows.", ["components"]);

	const inspector = new ComponentInspector();
	const allowedTypes = isV2 ? MessageTypes : LegacyTypes;

	for (const [index, component] of body.components.entries()) {
		const issue = inspector.inspect(component, ["components", index], allowedTypes);
		if (issue) return issue;
	}

	return null;
}

/**
 * Creates a component diagnostic without altering the reported path.
 *
 * @param message A description of the failed constraint.
 * @param path The field or component that failed validation.
 * @returns The component diagnostic.
 */
function createIssue(message: string, path: ComponentPath): ComponentIssue {
	return { code: "response.invalid_components", message, path };
}

/**
 * Checks whether a value is a non-null object rather than an array.
 *
 * @param value The value to inspect.
 * @returns Whether the value can be inspected as a component record.
 */
function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks an optional text field without treating null as an omitted value.
 *
 * @param value The field value.
 * @param maximum The maximum string length.
 * @returns Whether the field is omitted or contains an accepted string.
 */
function isOptionalText(value: unknown, maximum: number): value is string | undefined {
	return value === undefined || (typeof value === "string" && value.length <= maximum);
}

/**
 * Checks a required text field, including its trimmed nonempty constraint.
 *
 * @param value The field value.
 * @param maximum The maximum string length.
 * @returns Whether the field contains a nonempty accepted string.
 */
function isRequiredText(value: unknown, maximum: number): value is string {
	return typeof value === "string" && value.length <= maximum && value.trim().length > 0;
}

/**
 * Checks an integer against inclusive bounds.
 *
 * @param value The field value.
 * @param minimum The smallest accepted integer.
 * @param maximum The largest accepted integer.
 * @returns Whether the field is an integer within the accepted range.
 */
function isInteger(value: unknown, minimum: number, maximum: number): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= minimum &&
		value <= maximum
	);
}

/**
 * Checks the decimal snowflake representation accepted by component fields.
 *
 * @param value The field value.
 * @returns Whether the field contains 17 to 20 decimal digits.
 */
function isSnowflake(value: unknown): value is string {
	return typeof value === "string" && /^\d{17,20}$/.test(value);
}

/**
 * Checks HTTP(S) media URLs and attachment references.
 *
 * @param value The media URL.
 * @param attachmentOnly Whether only an uploaded attachment reference is accepted.
 * @returns Whether the URL uses an accepted media reference format.
 */
function isMediaURL(value: unknown, attachmentOnly = false): value is string {
	if (typeof value !== "string") return false;
	if (attachmentOnly) return /^attachment:\/\/[^/]+$/.test(value);

	return /^(https?:\/\/[^\s]+|attachment:\/\/[^/]+)$/.test(value);
}

export class ComponentInspector {
	/**
	 * Nonzero component IDs already encountered in this message.
	 */
	private readonly _componentIds = new Set<number>();

	/**
	 * Action identifiers already encountered in this message.
	 */
	private readonly _actionIds = new Set<string>();

	/**
	 * The number of visited components, including children and accessories.
	 */
	private _count = 0;

	/**
	 * Checks one component and recursively inspects its children.
	 *
	 * @param value The rendered component value.
	 * @param path The component's location in the response body.
	 * @param allowedTypes The component types accepted at this location.
	 * @returns The first constraint failure, or null when the component is valid.
	 */
	public inspect(
		value: unknown,
		path: ComponentPath,
		allowedTypes: readonly number[]
	): ComponentIssue | null {
		this._count++;

		if (this._count > 40)
			return createIssue(
				"A Components V2 message allows at most 40 components, including nested children and accessories.",
				path
			);

		if (
			!isObject(value) ||
			typeof value.type !== "number" ||
			!allowedTypes.includes(value.type)
		)
			return createIssue("This component type is not allowed in this position.", path);

		const component = value;
		const type = component.type as number;

		if (component.id !== undefined) {
			if (
				!isInteger(component.id, 0, 0xffffffff) ||
				(component.id !== 0 && this._componentIds.has(component.id))
			)
				return createIssue(
					"Component IDs must be unique unsigned 32-bit integers (or 0 for automatic assignment).",
					[...path, "id"]
				);

			if (component.id !== 0) this._componentIds.add(component.id);
		}

		for (const field of ["disabled", "spoiler", "divider"]) {
			if (component[field] !== undefined && typeof component[field] !== "boolean")
				return createIssue(`${field} must be a boolean.`, [...path, field]);
		}

		const isButton = type === ComponentType.Button;
		const isSelect = SelectTypes.includes(type);
		const needsActionId =
			isSelect ||
			(isButton &&
				component.style !== ButtonStyle.Link &&
				component.style !== ButtonStyle.Premium);

		if (needsActionId) {
			if (
				!isRequiredText(component.custom_id, 100) ||
				this._actionIds.has(component.custom_id)
			)
				return createIssue(
					"Action identifiers must contain 1–100 characters and be unique in the message.",
					[...path, "custom_id"]
				);

			this._actionIds.add(component.custom_id);
		}

		if (isButton) return this._inspectButton(component, path);
		if (isSelect) return this._inspectSelect(component, path);

		switch (type) {
			case ComponentType.TextDisplay:
				if (!isRequiredText(component.content, 4000))
					return createIssue("Text displays need 1–4000 characters.", [
						...path,
						"content"
					]);

				return null;

			case ComponentType.Thumbnail:
				if (
					!isObject(component.media) ||
					!isMediaURL(component.media.url) ||
					!isOptionalText(component.description ?? undefined, 1024)
				)
					return createIssue(
						"Thumbnails need a media URL and alt text of at most 1024 characters.",
						path
					);

				return null;

			case ComponentType.MediaGallery:
				return this._inspectGallery(component, path);

			case ComponentType.File:
				if (!isObject(component.file) || !isMediaURL(component.file.url, true))
					return createIssue(
						"File components must reference an uploaded attachment using attachment://filename.",
						[...path, "file"]
					);

				return null;

			case ComponentType.Separator:
				if (
					component.spacing !== undefined &&
					component.spacing !== 1 &&
					component.spacing !== 2
				)
					return createIssue("Separator spacing must be small (1) or large (2).", [
						...path,
						"spacing"
					]);

				return null;

			case ComponentType.Container:
				if (
					component.accent_color !== undefined &&
					component.accent_color !== null &&
					!isInteger(component.accent_color, 0, 0xffffff)
				)
					return createIssue(
						"Container accent colors must be RGB integers or null.",
						[...path, "accent_color"]
					);

				return this._inspectLayout(component, path);

			case ComponentType.ActionRow:
			case ComponentType.Section:
				return this._inspectLayout(component, path);

			default:
				return null;
		}
	}

	/**
	 * Checks button styles and the fields allowed by each style.
	 *
	 * @param component The rendered button.
	 * @param path The button's location.
	 * @returns The first button constraint failure, or null when valid.
	 */
	private _inspectButton(
		component: Record<string, unknown>,
		path: ComponentPath
	): ComponentIssue | null {
		if (!isInteger(component.style, ButtonStyle.Primary, ButtonStyle.Premium))
			return createIssue("Choose a button style from 1 to 6.", [...path, "style"]);

		if (component.style === ButtonStyle.Premium) {
			if (
				!isSnowflake(component.sku_id) ||
				["custom_id", "label", "url", "emoji"].some(
					field => component[field] !== undefined
				)
			)
				return createIssue(
					"Premium buttons need a SKU ID and cannot have a label, emoji, URL, or action identifier.",
					path
				);

			return null;
		}

		if (!isOptionalText(component.label, 80) || (!component.label && !component.emoji))
			return createIssue("Buttons need a label (up to 80 characters) or an emoji.", [
				...path,
				"label"
			]);

		if (
			component.emoji !== undefined &&
			(!isObject(component.emoji) ||
				(!component.emoji.name && !isSnowflake(component.emoji.id)))
		)
			return createIssue("Choose a Unicode emoji name or custom emoji ID.", [
				...path,
				"emoji"
			]);

		if (component.style === ButtonStyle.Link) {
			if (
				!isMediaURL(component.url) ||
				typeof component.url !== "string" ||
				!/^https?:/.test(component.url) ||
				component.url.length > 512 ||
				component.custom_id !== undefined ||
				component.sku_id !== undefined
			)
				return createIssue(
					"Link buttons need an HTTP(S) URL and no action identifier. Other buttons cannot have a URL or SKU ID.",
					path
				);
		} else if (component.url !== undefined || component.sku_id !== undefined) {
			return createIssue(
				"Link buttons need an HTTP(S) URL and no action identifier. Other buttons cannot have a URL or SKU ID.",
				path
			);
		}

		return null;
	}

	/**
	 * Checks selection limits, options, default values, and channel restrictions.
	 *
	 * @param component The rendered select menu.
	 * @param path The select menu's location.
	 * @returns The first select constraint failure, or null when valid.
	 */
	private _inspectSelect(
		component: Record<string, unknown>,
		path: ComponentPath
	): ComponentIssue | null {
		const minimum = component.min_values ?? 1;
		const maximum = component.max_values ?? 1;

		if (!isInteger(minimum, 0, 25) || !isInteger(maximum, 1, 25) || minimum > maximum)
			return createIssue(
				"Select minimum must be 0–25 and no greater than maximum (1–25).",
				path
			);

		if (!isOptionalText(component.placeholder, 150))
			return createIssue("Select placeholders may contain up to 150 characters.", [
				...path,
				"placeholder"
			]);

		const data = { component, path, minimum, maximum };
		const issue =
			component.type === ComponentType.StringSelect
				? this._inspectOptions(data)
				: this._inspectDefaults(data);

		if (issue) return issue;

		if (
			component.channel_types !== undefined &&
			(component.type !== ComponentType.ChannelSelect ||
				!Array.isArray(component.channel_types) ||
				component.channel_types.some(type => !SelectChannelTypes.includes(type)))
		)
			return createIssue("Choose supported channel types for a channel select.", [
				...path,
				"channel_types"
			]);

		return null;
	}

	/**
	 * Checks string-select options and their default selection count.
	 *
	 * @param data The select menu, its location, and validated selection bounds.
	 * @returns The first option constraint failure, or null when valid.
	 */
	private _inspectOptions(data: SelectInspectionData): ComponentIssue | null {
		const { component, path, maximum } = data;
		const options = component.options;

		if (
			!Array.isArray(options) ||
			!options.length ||
			options.length > 25 ||
			maximum > options.length
		)
			return createIssue(
				"String selects need 1–25 options and enough options for their maximum selections.",
				[...path, "options"]
			);

		const values = new Set<string>();
		let defaults = 0;

		for (const [index, option] of options.entries()) {
			if (
				!isObject(option) ||
				!isRequiredText(option.label, 100) ||
				!isRequiredText(option.value, 100) ||
				!isOptionalText(option.description, 100) ||
				values.has(option.value)
			)
				return createIssue(
					"Each select option needs a label and unique value (1–100 characters), with an optional description up to 100 characters.",
					[...path, "options", index]
				);

			values.add(option.value);
			if (option.default === true) defaults++;
		}

		if (defaults > maximum)
			return createIssue("Default selections exceed the select maximum.", [
				...path,
				"options"
			]);

		return null;
	}

	/**
	 * Checks default entities for automatically populated select menus.
	 *
	 * @param data The select menu, its location, and validated selection bounds.
	 * @returns The first default-value constraint failure, or null when valid.
	 */
	private _inspectDefaults(data: SelectInspectionData): ComponentIssue | null {
		const { component, path, minimum, maximum } = data;
		const defaults = component.default_values;
		if (defaults === undefined) return null;

		if (
			!Array.isArray(defaults) ||
			(defaults.length > 0 && (defaults.length < minimum || defaults.length > maximum))
		)
			return createIssue("Default selections must fit the select minimum and maximum.", [
				...path,
				"default_values"
			]);

		const allowedTypes = SelectDefaultTypes[component.type as number];
		const values = new Set<string>();

		for (const [index, value] of defaults.entries()) {
			if (
				!isObject(value) ||
				!isSnowflake(value.id) ||
				!allowedTypes?.includes(value.type as string) ||
				values.has(`${value.type}:${value.id}`)
			)
				return createIssue(
					"Default selections need unique server IDs and a matching user, role, or channel type.",
					[...path, "default_values", index]
				);

			values.add(`${value.type}:${value.id}`);
		}

		return null;
	}

	/**
	 * Checks gallery item counts, media references, and optional descriptions.
	 *
	 * @param component The rendered gallery.
	 * @param path The gallery's location.
	 * @returns The first gallery constraint failure, or null when valid.
	 */
	private _inspectGallery(
		component: Record<string, unknown>,
		path: ComponentPath
	): ComponentIssue | null {
		if (
			!Array.isArray(component.items) ||
			!component.items.length ||
			component.items.length > 10
		)
			return createIssue("Media galleries need 1–10 items.", [...path, "items"]);

		for (const [index, item] of component.items.entries()) {
			if (
				!isObject(item) ||
				!isObject(item.media) ||
				!isMediaURL(item.media.url) ||
				!isOptionalText(item.description ?? undefined, 1024) ||
				(item.spoiler !== undefined && typeof item.spoiler !== "boolean")
			)
				return createIssue(
					"Each gallery item needs a media URL, optional alt text (up to 1024 characters), and a boolean spoiler setting.",
					[...path, "items", index]
				);
		}

		return null;
	}

	/**
	 * Checks row, section, and container children in their original traversal order.
	 *
	 * @param component The rendered layout component.
	 * @param path The layout's location.
	 * @returns The first layout or descendant constraint failure, or null when valid.
	 */
	private _inspectLayout(
		component: Record<string, unknown>,
		path: ComponentPath
	): ComponentIssue | null {
		const type = component.type;
		const children = component.components;
		let maximum = 40;
		let allowedTypes = ContainerTypes;

		if (type === ComponentType.ActionRow) {
			maximum = 5;
			allowedTypes = ActionRowTypes;
		} else if (type === ComponentType.Section) {
			maximum = 3;
			allowedTypes = SectionTypes;
		}

		if (!Array.isArray(children) || !children.length || children.length > maximum)
			return createIssue(`This layout needs between 1 and ${maximum} children.`, [
				...path,
				"components"
			]);

		if (type === ComponentType.ActionRow) {
			const hasButtons = children.every(
				child => isObject(child) && child.type === ComponentType.Button
			);
			const hasSelect =
				children.length === 1 &&
				isObject(children[0]) &&
				SelectTypes.includes(children[0].type as number);

			if (!hasButtons && !hasSelect)
				return createIssue(
					"An action row holds up to five buttons or one select menu.",
					[...path, "components"]
				);
		}

		for (const [index, child] of children.entries()) {
			const issue = this.inspect(child, [...path, "components", index], allowedTypes);
			if (issue) return issue;
		}

		if (type === ComponentType.Section)
			return this.inspect(component.accessory, [...path, "accessory"], AccessoryTypes);

		return null;
	}
}
