import type { EmbedType } from "@discordjs/core";

import type { EmbedMediaFlagsBitField } from "../../bitfields/index.js";
import type { Serialized } from "../../Utils.js";

/**
 * Author information displayed by an embed.
 */
export type EmbedAuthor = {
	/**
	 * The author's name.
	 */
	name: string;

	/**
	 * The author's URL.
	 */
	url: string | null;

	/**
	 * The author's icon URL.
	 */
	iconUrl: string | null;

	/**
	 * Discord's proxied author icon URL.
	 */
	proxyIconUrl: string | null;
};

/**
 * A named field displayed by an embed.
 */
export type EmbedField = {
	/**
	 * The field name.
	 */
	name: string;

	/**
	 * The field value.
	 */
	value: string;

	/**
	 * Whether the field should be displayed inline.
	 */
	inline: boolean;
};

/**
 * Footer information displayed by an embed.
 */
export type EmbedFooter = {
	/**
	 * The footer text.
	 */
	text: string;

	/**
	 * The footer icon URL.
	 */
	iconUrl: string | null;

	/**
	 * Discord's proxied footer icon URL.
	 */
	proxyIconUrl: string | null;
};

/**
 * Image, thumbnail, or video data displayed by an embed.
 */
export type EmbedMedia = {
	/**
	 * The media URL.
	 */
	url: string | null;

	/**
	 * Discord's proxied media URL.
	 */
	proxyUrl: string | null;

	/**
	 * The media content type.
	 */
	contentType: string | null;

	/**
	 * Alternative text for the media.
	 */
	description: string | null;

	/**
	 * The media flags.
	 */
	flags: EmbedMediaFlagsBitField;

	/**
	 * The media height.
	 */
	height: number | null;

	/**
	 * The media width.
	 */
	width: number | null;

	/**
	 * The ThumbHash placeholder.
	 */
	placeholder: string | null;

	/**
	 * The ThumbHash placeholder version.
	 */
	placeholderVersion: number | null;
};

/** The JSON-safe representation of embed media. */
export type EmbedMediaJSON = Serialized<EmbedMedia>;

/**
 * Provider information displayed by an embed.
 */
export type EmbedProvider = {
	/**
	 * The provider name.
	 */
	name: string | null;

	/**
	 * The provider URL.
	 */
	url: string | null;
};

/**
 * Rich embed content attached to a message.
 */
export type Embed = {
	/**
	 * The embed title.
	 */
	title: string | null;

	/**
	 * The embed type.
	 */
	type: EmbedType | null;

	/**
	 * The embed description.
	 */
	description: string | null;

	/**
	 * The embed URL.
	 */
	url: string | null;

	/**
	 * The timestamp displayed by the embed.
	 */
	timestamp: number | null;

	/**
	 * The date displayed by the embed.
	 */
	createdAt: Date | null;

	/**
	 * The embed RGB color.
	 */
	color: number | null;

	/**
	 * The embed color formatted as a hexadecimal color.
	 */
	hexColor: `#${string}` | null;

	/**
	 * The embed footer.
	 */
	footer: EmbedFooter | null;

	/**
	 * The embed image.
	 */
	image: EmbedMedia | null;

	/**
	 * The embed thumbnail.
	 */
	thumbnail: EmbedMedia | null;

	/**
	 * The embed video.
	 */
	video: EmbedMedia | null;

	/**
	 * The embed provider.
	 */
	provider: EmbedProvider | null;

	/**
	 * The embed author.
	 */
	author: EmbedAuthor | null;

	/**
	 * Fields displayed by the embed.
	 */
	fields: EmbedField[];
};

/** The JSON-safe representation of an embed. */
export type EmbedJSON = Serialized<Embed>;
