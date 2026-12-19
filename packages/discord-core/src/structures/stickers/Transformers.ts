import type { APIStickerPack } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import { transformSticker } from "../messages/RelatedTransformers.js";
import type { StickerPack } from "./StickerPack.js";

/**
 * Transforms a standard Discord sticker pack.
 *
 * @param client The client that owns the sticker pack.
 * @param data The raw sticker pack.
 * @returns The normalized sticker pack.
 */
export function transformStickerPack(client: Client, data: APIStickerPack): StickerPack {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		coverStickerId: data.cover_sticker_id ?? null,
		stickers: data.stickers.map(sticker => transformSticker(client, sticker)),
		name: data.name,
		skuId: data.sku_id,
		description: data.description,
		bannerAssetId: data.banner_asset_id ?? null,
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}
