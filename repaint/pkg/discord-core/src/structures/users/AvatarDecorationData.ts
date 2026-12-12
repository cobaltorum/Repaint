import type { Snowflake } from "@discordjs/core";

/**
 * A cosmetic avatar decoration owned by a user or guild member.
 */
export type AvatarDecorationData = {
	/**
	 * The id of the avatar decoration's SKU.
	 */
	skuId: Snowflake;

	/**
	 * The avatar decoration's hash.
	 */
	asset: string;
};
