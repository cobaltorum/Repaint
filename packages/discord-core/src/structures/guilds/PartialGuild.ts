import type { GuildFeature, GuildVerificationLevel, Snowflake } from "@discordjs/core";

/**
 * Guild data returned by endpoints that do not provide a complete guild.
 */
export type PartialGuild = {
	/**
	 * The guild ID.
	 */
	id: Snowflake;

	/**
	 * The guild name when Discord supplies it.
	 */
	name: string | null;

	/**
	 * The guild icon hash.
	 */
	icon: string | null;

	/**
	 * The guild invite splash hash.
	 */
	splash: string | null;

	/**
	 * The guild discovery splash hash.
	 */
	discoverySplash: string | null;

	/**
	 * The guild banner hash.
	 */
	banner: string | null;

	/**
	 * The guild description.
	 */
	description: string | null;

	/**
	 * Features enabled for the guild.
	 */
	features: GuildFeature[];

	/**
	 * The guild verification level when Discord supplies it.
	 */
	verificationLevel: GuildVerificationLevel | null;

	/**
	 * The guild vanity URL code.
	 */
	vanityURLCode: string | null;
};
