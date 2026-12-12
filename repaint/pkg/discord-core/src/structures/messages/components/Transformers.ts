import {
	ButtonStyle,
	ComponentType,
	SelectMenuDefaultValueType,
	SeparatorSpacingSize,
	type APIButtonComponent,
	type APIBaseComponent,
	type APIMediaGalleryItem,
	type APIMessageComponent,
	type APIMessageComponentEmoji,
	type APISectionComponent,
	type APISelectMenuComponent,
	type APISelectMenuDefaultValue,
	type APISelectMenuOption,
	type APIThumbnailComponent,
	type APIUnfurledMediaItem
} from "@discordjs/core";

import { UnfurledMediaItemFlagsBitField } from "../../bitfields/index.js";
import { parseStructureJSON } from "../../Utils.js";
import type {
	ActionRowComponent,
	BaseSelectMenuComponent,
	ButtonComponent,
	ComponentEmoji,
	ContainerComponent,
	FileComponent,
	MediaGalleryComponent,
	MediaGalleryItem,
	MessageComponent,
	MessageComponentJSON,
	InteractiveButtonComponent,
	LinkButtonComponent,
	PremiumButtonComponent,
	SectionComponent,
	SelectMenuComponent,
	SelectMenuDefaultValue,
	StringSelectMenuOption,
	TextDisplayComponent,
	ThumbnailComponent,
	UnfurledMediaItem
} from "./Components.js";

/**
 * Common fields returned by the component base transformer.
 */
type TransformedComponentBase<Type extends ComponentType> = {
	/**
	 * The component type.
	 */
	type: Type;

	/**
	 * The optional numeric component identifier.
	 */
	id: number | null;
};

/**
 * Transforms a raw Discord message component into its concrete Client shape.
 *
 * @param data The raw message component.
 * @returns The transformed component.
 */
export function transformMessageComponent(data: APIMessageComponent): MessageComponent {
	switch (data.type) {
		case ComponentType.ActionRow:
			return {
				...transformComponentBase(data),
				components: data.components.map(component =>
					transformMessageComponent(component)
				) as ActionRowComponent["components"]
			};
		case ComponentType.Button:
			return transformButtonComponent(data);
		case ComponentType.StringSelect:
		case ComponentType.UserSelect:
		case ComponentType.RoleSelect:
		case ComponentType.MentionableSelect:
		case ComponentType.ChannelSelect:
			return transformSelectMenuComponent(data);
		case ComponentType.Section:
			return transformSectionComponent(data);
		case ComponentType.TextDisplay:
			return {
				...transformComponentBase(data),
				content: data.content
			} as TextDisplayComponent;
		case ComponentType.Thumbnail:
			return transformThumbnailComponent(data);
		case ComponentType.MediaGallery:
			return {
				...transformComponentBase(data),
				items: data.items.map(transformMediaGalleryItem)
			} as MediaGalleryComponent;
		case ComponentType.File:
			return {
				...transformComponentBase(data),
				file: transformUnfurledMediaItem(data.file),
				spoiler: data.spoiler ?? false,
				name: data.name ?? null,
				size: data.size ?? null
			} as FileComponent;
		case ComponentType.Separator:
			return {
				...transformComponentBase(data),
				divider: data.divider ?? true,
				spacing: data.spacing ?? SeparatorSpacingSize.Small
			};
		case ComponentType.Container: {
			const accentColor = data.accent_color ?? null;

			return {
				...transformComponentBase(data),
				accentColor,
				hexAccentColor:
					accentColor === null
						? null
						: `#${accentColor.toString(16).padStart(6, "0")}`,
				spoiler: data.spoiler ?? false,
				components: data.components.map(component =>
					transformMessageComponent(component)
				) as ContainerComponent["components"]
			};
		}
		default:
			throw new RangeError(
				`Unsupported message component type: ${(data as APIBaseComponent<ComponentType>).type}`
			);
	}
}

/**
 * Restores a message component previously serialized as JSON.
 *
 * @param data The parsed or stringified component data.
 * @returns The restored message component.
 */
export function messageComponentFromJSON(data: MessageComponentJSON | string): MessageComponent {
	return restoreComponentValue(parseStructureJSON(data)) as MessageComponent;
}

/**
 * Recursively restores processed values in a serialized component tree.
 *
 * @param value The serialized component value.
 * @returns The restored component value.
 */
function restoreComponentValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(restoreComponentValue);
	if (typeof value !== "object" || value === null) return value;

	const restored: Record<string, unknown> = {};

	for (const [key, entry] of Object.entries(value)) {
		restored[key] =
			key === "flags"
				? new UnfurledMediaItemFlagsBitField(BigInt(entry as string))
				: restoreComponentValue(entry);
	}

	return restored;
}

/**
 * Transforms a raw Discord button component.
 *
 * @param data The raw button component.
 * @returns The transformed button.
 */
export function transformButtonComponent(data: APIButtonComponent): ButtonComponent {
	const base = {
		...transformComponentBase(data),
		style: data.style,
		disabled: data.disabled ?? false
	};

	if (data.style === ButtonStyle.Premium) {
		return {
			...base,
			skuId: data.sku_id
		} as PremiumButtonComponent;
	}

	const labeled = {
		...base,
		label: data.label ?? null,
		emoji: data.emoji ? transformComponentEmoji(data.emoji) : null
	};

	if (data.style === ButtonStyle.Link) {
		return {
			...labeled,
			url: data.url
		} as LinkButtonComponent;
	}

	return {
		...labeled,
		customId: data.custom_id
	} as InteractiveButtonComponent;
}

/**
 * Transforms a raw Discord select menu component.
 *
 * @param data The raw select menu component.
 * @returns The transformed select menu.
 */
export function transformSelectMenuComponent(data: APISelectMenuComponent): SelectMenuComponent {
	const base = transformSelectMenuBase(data);

	switch (data.type) {
		case ComponentType.StringSelect:
			return {
				...base,
				options: data.options.map(transformStringSelectMenuOption)
			} as SelectMenuComponent;
		case ComponentType.ChannelSelect:
			return {
				...base,
				defaultValues: (data.default_values ?? []).map(transformSelectMenuDefaultValue),
				channelTypes: data.channel_types ?? []
			} as SelectMenuComponent;
		case ComponentType.UserSelect:
		case ComponentType.RoleSelect:
		case ComponentType.MentionableSelect:
			return {
				...base,
				defaultValues: (data.default_values ?? []).map(transformSelectMenuDefaultValue)
			} as SelectMenuComponent;
	}
}

/**
 * Transforms the fields shared by every select menu component.
 *
 * @param data The raw select menu component.
 * @returns The transformed common fields.
 */
function transformSelectMenuBase(
	data: APISelectMenuComponent
): BaseSelectMenuComponent<APISelectMenuComponent["type"]> {
	return {
		...transformComponentBase(data),
		customId: data.custom_id,
		placeholder: data.placeholder ?? null,
		minValues: data.min_values ?? 1,
		maxValues: data.max_values ?? 1,
		disabled: data.disabled ?? false,
		required: data.required ?? true
	};
}

/**
 * Transforms a raw string select menu option.
 *
 * @param data The raw select option.
 * @returns The transformed select option.
 */
export function transformStringSelectMenuOption(data: APISelectMenuOption): StringSelectMenuOption {
	return {
		label: data.label,
		value: data.value,
		description: data.description ?? null,
		emoji: data.emoji ? transformComponentEmoji(data.emoji) : null,
		default: data.default ?? false
	};
}

/**
 * Transforms a raw select menu default value.
 *
 * @param data The raw default value.
 * @returns The transformed default value.
 */
export function transformSelectMenuDefaultValue(
	data: APISelectMenuDefaultValue<SelectMenuDefaultValueType>
): SelectMenuDefaultValue {
	return {
		id: data.id,
		type: data.type
	};
}

/**
 * Transforms a raw component emoji.
 *
 * @param data The raw component emoji.
 * @returns The transformed component emoji.
 */
export function transformComponentEmoji(data: APIMessageComponentEmoji): ComponentEmoji {
	return {
		id: data.id ?? null,
		name: data.name ?? null,
		animated: data.animated ?? false
	};
}

/**
 * Transforms a raw Components v2 section.
 *
 * @param data The raw section component.
 * @returns The transformed section.
 */
function transformSectionComponent(data: APISectionComponent): SectionComponent {
	return {
		...transformComponentBase(data),
		components: data.components.map(component =>
			transformMessageComponent(component)
		) as TextDisplayComponent[],
		accessory: transformMessageComponent(data.accessory) as SectionComponent["accessory"]
	};
}

/**
 * Transforms a raw Components v2 thumbnail.
 *
 * @param data The raw thumbnail component.
 * @returns The transformed thumbnail.
 */
function transformThumbnailComponent(data: APIThumbnailComponent): ThumbnailComponent {
	return {
		...transformComponentBase(data),
		media: transformUnfurledMediaItem(data.media),
		description: data.description ?? null,
		spoiler: data.spoiler ?? false
	};
}

/**
 * Transforms a raw media gallery item.
 *
 * @param data The raw media gallery item.
 * @returns The transformed gallery item.
 */
function transformMediaGalleryItem(data: APIMediaGalleryItem): MediaGalleryItem {
	return {
		media: transformUnfurledMediaItem(data.media),
		description: data.description ?? null,
		spoiler: data.spoiler ?? false
	};
}

/**
 * Transforms a raw unfurled media item.
 *
 * @param data The raw media item.
 * @returns The transformed media item.
 */
export function transformUnfurledMediaItem(data: APIUnfurledMediaItem): UnfurledMediaItem {
	return {
		url: data.url,
		proxyUrl: data.proxy_url ?? null,
		width: data.width ?? null,
		height: data.height ?? null,
		placeholder: data.placeholder ?? null,
		placeholderVersion: data.placeholder_version ?? null,
		contentType: data.content_type ?? null,
		loadingState: data.loading_state ?? null,
		flags: new UnfurledMediaItemFlagsBitField(data.flags ?? 0),
		attachmentId: data.attachment_id ?? null
	};
}

/**
 * Transforms fields shared by every Discord component.
 *
 * @param data The raw component.
 * @returns The transformed common fields.
 */
function transformComponentBase<Type extends ComponentType>(
	data: APIBaseComponent<Type>
): TransformedComponentBase<Type> {
	return {
		type: data.type,
		id: data.id ?? null
	};
}
