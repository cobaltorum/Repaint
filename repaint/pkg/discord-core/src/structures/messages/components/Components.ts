import type {
	ButtonStyle,
	ChannelType,
	ComponentType,
	SelectMenuDefaultValueType,
	SeparatorSpacingSize,
	Snowflake,
	UnfurledMediaItemLoadingState
} from "@discordjs/core";

import type { UnfurledMediaItemFlagsBitField } from "../../bitfields/index.js";
import type { Serialized } from "../../Utils.js";

/**
 * Fields shared by every message component.
 */
export type BaseMessageComponent<Type extends ComponentType> = {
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
 * An emoji displayed by a button or string select option.
 */
export type ComponentEmoji = {
	/**
	 * The custom emoji ID.
	 */
	id: Snowflake | null;

	/**
	 * The custom or Unicode emoji name.
	 */
	name: string | null;

	/**
	 * Whether the custom emoji is animated.
	 */
	animated: boolean;
};

/**
 * A message action row.
 */
export type ActionRowComponent = BaseMessageComponent<ComponentType.ActionRow> & {
	/**
	 * Components contained by the row.
	 */
	components: ActionRowChildComponent[];
};

/**
 * Fields shared by every button component.
 */
export type BaseButtonComponent<Style extends ButtonStyle> =
	BaseMessageComponent<ComponentType.Button> & {
		/**
		 * The button style.
		 */
		style: Style;

		/**
		 * Whether the button is disabled.
		 */
		disabled: boolean;
	};

/**
 * A button that sends a component interaction.
 */
export type InteractiveButtonComponent = BaseButtonComponent<
	ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger
> & {
	/**
	 * The developer-defined interaction identifier.
	 */
	customId: string;

	/**
	 * The text displayed on the button.
	 */
	label: string | null;

	/**
	 * The emoji displayed on the button.
	 */
	emoji: ComponentEmoji | null;
};

/**
 * A button that opens an external URL.
 */
export type LinkButtonComponent = BaseButtonComponent<ButtonStyle.Link> & {
	/**
	 * The URL opened by the button.
	 */
	url: string;

	/**
	 * The text displayed on the button.
	 */
	label: string | null;

	/**
	 * The emoji displayed on the button.
	 */
	emoji: ComponentEmoji | null;
};

/**
 * A button that opens a premium SKU purchase flow.
 */
export type PremiumButtonComponent = BaseButtonComponent<ButtonStyle.Premium> & {
	/**
	 * The purchasable SKU ID.
	 */
	skuId: Snowflake;
};

/**
 * Any concrete button component.
 */
export type ButtonComponent =
	InteractiveButtonComponent | LinkButtonComponent | PremiumButtonComponent;

/**
 * Fields shared by every select menu component.
 */
export type BaseSelectMenuComponent<Type extends ComponentType> = BaseMessageComponent<Type> & {
	/**
	 * The developer-defined interaction identifier.
	 */
	customId: string;

	/**
	 * Placeholder text displayed before a selection is made.
	 */
	placeholder: string | null;

	/**
	 * The minimum number of selections.
	 */
	minValues: number;

	/**
	 * The maximum number of selections.
	 */
	maxValues: number;

	/**
	 * Whether the select menu is disabled.
	 */
	disabled: boolean;

	/**
	 * Whether a selection is required in a modal.
	 */
	required: boolean;
};

/**
 * An emoji displayed by a string select option.
 */
export type StringSelectMenuOption = {
	/**
	 * The user-facing option label.
	 */
	label: string;

	/**
	 * The developer-defined option value.
	 */
	value: string;

	/**
	 * Additional text describing the option.
	 */
	description: string | null;

	/**
	 * The emoji displayed beside the option.
	 */
	emoji: ComponentEmoji | null;

	/**
	 * Whether the option is selected by default.
	 */
	default: boolean;
};

/**
 * A select menu with developer-defined string options.
 */
export type StringSelectMenuComponent = BaseSelectMenuComponent<ComponentType.StringSelect> & {
	/**
	 * Options available in the select menu.
	 */
	options: StringSelectMenuOption[];
};

/**
 * An entity selected by default in an auto-populated select menu.
 */
export type SelectMenuDefaultValue = {
	/**
	 * The selected entity ID.
	 */
	id: Snowflake;

	/**
	 * The selected entity type.
	 */
	type: SelectMenuDefaultValueType;
};

/**
 * A select menu populated with Discord users.
 */
export type UserSelectMenuComponent = BaseSelectMenuComponent<ComponentType.UserSelect> & {
	/**
	 * Users selected by default.
	 */
	defaultValues: SelectMenuDefaultValue[];
};

/**
 * A select menu populated with Discord roles.
 */
export type RoleSelectMenuComponent = BaseSelectMenuComponent<ComponentType.RoleSelect> & {
	/**
	 * Roles selected by default.
	 */
	defaultValues: SelectMenuDefaultValue[];
};

/**
 * A select menu populated with Discord users and roles.
 */
export type MentionableSelectMenuComponent =
	BaseSelectMenuComponent<ComponentType.MentionableSelect> & {
		/**
		 * Mentionable entities selected by default.
		 */
		defaultValues: SelectMenuDefaultValue[];
	};

/**
 * A select menu populated with Discord channels.
 */
export type ChannelSelectMenuComponent = BaseSelectMenuComponent<ComponentType.ChannelSelect> & {
	/**
	 * Channels selected by default.
	 */
	defaultValues: SelectMenuDefaultValue[];

	/**
	 * Channel types included by the menu.
	 */
	channelTypes: ChannelType[];
};

/**
 * Any concrete select menu component.
 */
export type SelectMenuComponent =
	| StringSelectMenuComponent
	| UserSelectMenuComponent
	| RoleSelectMenuComponent
	| MentionableSelectMenuComponent
	| ChannelSelectMenuComponent;

/**
 * Media resolved for a Components v2 content component.
 */
export type UnfurledMediaItem = {
	/**
	 * The source URL or attachment reference.
	 */
	url: string;

	/**
	 * Discord's proxied URL for the media.
	 */
	proxyUrl: string | null;

	/**
	 * The media width.
	 */
	width: number | null;

	/**
	 * The media height.
	 */
	height: number | null;

	/**
	 * The ThumbHash placeholder.
	 */
	placeholder: string | null;

	/**
	 * The ThumbHash placeholder version.
	 */
	placeholderVersion: number | null;

	/**
	 * The media content type.
	 */
	contentType: string | null;

	/**
	 * The current media loading state.
	 */
	loadingState: UnfurledMediaItemLoadingState | null;

	/**
	 * The media item flags.
	 */
	flags: UnfurledMediaItemFlagsBitField;

	/**
	 * The uploaded attachment ID.
	 */
	attachmentId: Snowflake | null;
};

/** The JSON-safe representation of an unfurled media item. */
export type UnfurledMediaItemJSON = Serialized<UnfurledMediaItem>;

/**
 * Markdown text displayed as a Components v2 content block.
 */
export type TextDisplayComponent = BaseMessageComponent<ComponentType.TextDisplay> & {
	/**
	 * The Markdown content.
	 */
	content: string;
};

/**
 * A small media accessory displayed beside a section.
 */
export type ThumbnailComponent = BaseMessageComponent<ComponentType.Thumbnail> & {
	/**
	 * The displayed media.
	 */
	media: UnfurledMediaItem;

	/**
	 * Alternative text for the media.
	 */
	description: string | null;

	/**
	 * Whether the media is hidden behind a spoiler.
	 */
	spoiler: boolean;
};

/**
 * A group of text blocks displayed with an accessory.
 */
export type SectionComponent = BaseMessageComponent<ComponentType.Section> & {
	/**
	 * Text blocks contained by the section.
	 */
	components: TextDisplayComponent[];

	/**
	 * The button or thumbnail displayed beside the section.
	 */
	accessory: ButtonComponent | ThumbnailComponent;
};

/**
 * One item in a media gallery.
 */
export type MediaGalleryItem = {
	/**
	 * The displayed media.
	 */
	media: UnfurledMediaItem;

	/**
	 * Alternative text for the media.
	 */
	description: string | null;

	/**
	 * Whether the media is hidden behind a spoiler.
	 */
	spoiler: boolean;
};

/**
 * A Components v2 media gallery.
 */
export type MediaGalleryComponent = BaseMessageComponent<ComponentType.MediaGallery> & {
	/**
	 * Media displayed by the gallery.
	 */
	items: MediaGalleryItem[];
};

/**
 * An attached file displayed as message content.
 */
export type FileComponent = BaseMessageComponent<ComponentType.File> & {
	/**
	 * The displayed file.
	 */
	file: UnfurledMediaItem;

	/**
	 * Whether the file is hidden behind a spoiler.
	 */
	spoiler: boolean;

	/**
	 * The filename supplied by Discord.
	 */
	name: string | null;

	/**
	 * The file size in bytes.
	 */
	size: number | null;
};

/**
 * Vertical spacing and an optional divider between content components.
 */
export type SeparatorComponent = BaseMessageComponent<ComponentType.Separator> & {
	/**
	 * Whether a visible divider is displayed.
	 */
	divider: boolean;

	/**
	 * The amount of vertical padding.
	 */
	spacing: SeparatorSpacingSize;
};

/**
 * A visually grouped set of Components v2 content.
 */
export type ContainerComponent = BaseMessageComponent<ComponentType.Container> & {
	/**
	 * The RGB accent color.
	 */
	accentColor: number | null;

	/**
	 * The accent color formatted as a hexadecimal color.
	 */
	hexAccentColor: `#${string}` | null;

	/**
	 * Whether the container is hidden behind a spoiler.
	 */
	spoiler: boolean;

	/**
	 * Components contained by the container.
	 */
	components: ContainerChildComponent[];
};

/**
 * Components that can appear inside an action row.
 */
export type ActionRowChildComponent = ButtonComponent | SelectMenuComponent;

/**
 * Components that can appear inside a Components v2 container.
 */
export type ContainerChildComponent =
	| ActionRowComponent
	| TextDisplayComponent
	| SectionComponent
	| MediaGalleryComponent
	| FileComponent
	| SeparatorComponent;

/**
 * Any concrete component that can appear on a Discord message.
 */
export type MessageComponent =
	| ActionRowComponent
	| ButtonComponent
	| SelectMenuComponent
	| SectionComponent
	| TextDisplayComponent
	| ThumbnailComponent
	| MediaGalleryComponent
	| FileComponent
	| SeparatorComponent
	| ContainerComponent;

/** The JSON-safe representation of a message component. */
export type MessageComponentJSON = Serialized<MessageComponent>;
