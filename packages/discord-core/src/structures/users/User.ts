import type { Snowflake, UserPremiumType } from "@discordjs/core";
import type { AvatarDecorationData } from "./AvatarDecorationData.js";
import type { UserCollectibles, PrimaryGuild } from "./Related.js";
import type { UserFlagsBitField } from "../bitfields/index.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * A Discord user.
 */
export type User = SerializableStructure & {
	/**
	 * The user's unique ID.
	 */
	id: Snowflake;

	/**
	 * The timestamp encoded in the user's ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the user's ID.
	 */
	createdAt: Date;

	/**
	 * Whether the user is a bot.
	 */
	bot: boolean;

	/**
	 * Whether the user is a system user.
	 */
	system: boolean;

	/**
	 * The user's username.
	 */
	username: string;

	/**
	 * The name that should be displayed for the user.
	 */
	readonly displayName: string;

	/**
	 * The user's global display name.
	 */
	globalName: string | null;

	/**
	 * The user's discriminator, a 4-digit number used to differentiate users with the same username.
	 */
	discriminator: string;

	/**
	 * The user's legacy tag, or username for a migrated account.
	 */
	readonly tag: string;

	/**
	 * The user's avatar hash.
	 */
	avatar: string | null;

	/**
	 * The user's banner hash.
	 */
	banner: string | null;

	/**
	 * The user's banner color.
	 */
	accentColor: number | null;

	/**
	 * The user's avatar decoration data, if they have one.
	 */
	avatarDecorationData: AvatarDecorationData | null;

	/**
	 * Collectible items displayed on the user's profile.
	 */
	collectibles: UserCollectibles | null;

	/**
	 * The guild identity displayed on the user's profile.
	 */
	primaryGuild: PrimaryGuild | null;

	/**
	 * The user's public account flags.
	 */
	flags: UserFlagsBitField;

	/**
	 * The user's Nitro subscription type when supplied.
	 */
	premiumType: UserPremiumType | null;

	/**
	 * The user's selected locale when supplied.
	 */
	locale: string | null;

	/**
	 * Whether the user's email is verified when supplied.
	 */
	verified: boolean | null;

	/**
	 * Whether the user has multi-factor authentication enabled when supplied.
	 */
	mfaEnabled: boolean | null;

	/**
	 * The user's email address when supplied through OAuth2.
	 */
	email: string | null;

	/**
	 * @returns The user's custom or default avatar URL.
	 */
	displayAvatarURL(): string;

	/**
	 * @returns The user's banner URL, or undefined if the user has no banner.
	 */
	displayBannerURL(): string | null;

	/**
	 * Formats the user as a Discord mention.
	 *
	 * @returns A mention for the user.
	 */
	toString(): string;
};

/** The JSON-safe representation returned by {@link User.toJSON}. */
export type UserJSON = SerializedStructure<User>;
