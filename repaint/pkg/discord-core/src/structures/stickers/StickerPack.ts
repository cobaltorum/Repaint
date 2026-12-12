import type { Snowflake } from "@discordjs/core";
import type { Sticker } from "../messages/index.js";

/**
 * A pack of standard Discord stickers.
 */
export type StickerPack = {
	/**
	 * The sticker pack ID.
	 */
	id: Snowflake;

	/**
	 * The sticker displayed as the pack cover.
	 */
	coverStickerId: Snowflake | null;

	/**
	 * Stickers contained in the pack.
	 */
	stickers: Sticker[];

	/**
	 * The sticker pack name.
	 */
	name: string;

	/**
	 * The SKU associated with the pack.
	 */
	skuId: Snowflake;

	/**
	 * The sticker pack description.
	 */
	description: string;

	/**
	 * The pack banner asset ID.
	 */
	bannerAssetId: Snowflake | null;

	/**
	 * The timestamp encoded in the pack ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the pack ID.
	 */
	createdAt: Date;
};
