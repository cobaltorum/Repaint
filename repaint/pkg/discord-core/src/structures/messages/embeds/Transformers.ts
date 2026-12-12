import type {
	APIEmbed,
	APIEmbedAuthor,
	APIEmbedField,
	APIEmbedFooter,
	APIEmbedImage,
	APIEmbedProvider,
	APIEmbedThumbnail,
	APIEmbedVideo
} from "@discordjs/core";

import { EmbedMediaFlagsBitField } from "../../bitfields/index.js";
import { parseStructureJSON } from "../../Utils.js";
import type {
	Embed,
	EmbedAuthor,
	EmbedField,
	EmbedFooter,
	EmbedJSON,
	EmbedMedia,
	EmbedMediaJSON,
	EmbedProvider
} from "./Embeds.js";

/**
 * Transforms a raw Discord embed.
 *
 * @param data The raw embed.
 * @returns The transformed embed.
 */
export function transformEmbed(data: APIEmbed): Embed {
	const timestamp = data.timestamp ? Date.parse(data.timestamp) : null;
	const color = data.color ?? null;

	return {
		title: data.title ?? null,
		type: data.type ?? null,
		description: data.description ?? null,
		url: data.url ?? null,
		timestamp,
		createdAt: timestamp === null ? null : new Date(timestamp),
		color,
		hexColor: color === null ? null : `#${color.toString(16).padStart(6, "0")}`,
		footer: data.footer ? transformEmbedFooter(data.footer) : null,
		image: data.image ? transformEmbedMedia(data.image) : null,
		thumbnail: data.thumbnail ? transformEmbedMedia(data.thumbnail) : null,
		video: data.video ? transformEmbedMedia(data.video) : null,
		provider: data.provider ? transformEmbedProvider(data.provider) : null,
		author: data.author ? transformEmbedAuthor(data.author) : null,
		fields: (data.fields ?? []).map(transformEmbedField)
	};
}

/**
 * Restores an embed previously serialized as JSON.
 *
 * @param data The parsed or stringified embed data.
 * @returns The restored embed.
 */
export function embedFromJSON(data: EmbedJSON | string): Embed {
	const embed = parseStructureJSON(data);

	return {
		...embed,
		createdAt: embed.createdAt === null ? null : new Date(embed.createdAt),
		image: embedMediaFromJSON(embed.image),
		thumbnail: embedMediaFromJSON(embed.thumbnail),
		video: embedMediaFromJSON(embed.video)
	};
}

/**
 * Restores embed media previously serialized as JSON.
 *
 * @param data The serialized embed media.
 * @returns The restored embed media.
 */
export function embedMediaFromJSON(data: EmbedMediaJSON | null): EmbedMedia | null {
	return data === null
		? null
		: {
				...data,
				flags: new EmbedMediaFlagsBitField(BigInt(data.flags))
			};
}

/**
 * Transforms raw embed author information.
 *
 * @param data The raw embed author.
 * @returns The transformed embed author.
 */
export function transformEmbedAuthor(data: APIEmbedAuthor): EmbedAuthor {
	return {
		name: data.name,
		url: data.url ?? null,
		iconUrl: data.icon_url ?? null,
		proxyIconUrl: data.proxy_icon_url ?? null
	};
}

/**
 * Transforms a raw embed field.
 *
 * @param data The raw embed field.
 * @returns The transformed embed field.
 */
export function transformEmbedField(data: APIEmbedField): EmbedField {
	return {
		name: data.name,
		value: data.value,
		inline: data.inline ?? false
	};
}

/**
 * Transforms raw embed footer information.
 *
 * @param data The raw embed footer.
 * @returns The transformed embed footer.
 */
export function transformEmbedFooter(data: APIEmbedFooter): EmbedFooter {
	return {
		text: data.text,
		iconUrl: data.icon_url ?? null,
		proxyIconUrl: data.proxy_icon_url ?? null
	};
}

/**
 * Transforms raw embed image, thumbnail, or video data.
 *
 * @param data The raw embed media.
 * @returns The transformed embed media.
 */
export function transformEmbedMedia(
	data: APIEmbedImage | APIEmbedThumbnail | APIEmbedVideo
): EmbedMedia {
	return {
		url: data.url ?? null,
		proxyUrl: data.proxy_url ?? null,
		contentType: data.content_type ?? null,
		description: data.description ?? null,
		flags: new EmbedMediaFlagsBitField(data.flags ?? 0),
		height: data.height ?? null,
		width: data.width ?? null,
		placeholder: data.placeholder ?? null,
		placeholderVersion: data.placeholder_version ?? null
	};
}

/**
 * Transforms raw embed provider information.
 *
 * @param data The raw embed provider.
 * @returns The transformed embed provider.
 */
export function transformEmbedProvider(data: APIEmbedProvider): EmbedProvider {
	return {
		name: data.name ?? null,
		url: data.url ?? null
	};
}
