import type { Snowflake } from "@discordjs/core";
import type { PermissionsBitField, RoleFlagsBitField } from "../bitfields/index.js";
import type { Guild } from "./Guild.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * A role configured in a guild.
 */
export type Role = SerializableStructure & {
	/**
	 * The ID of the role.
	 */
	id: Snowflake;

	/**
	 * The ID of the guild the role belongs to.
	 */
	guildId: Snowflake;

	/**
	 * The cached guild this role belongs to.
	 */
	readonly guild: Guild | null;

	/**
	 * The timestamp encoded in the role's ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the role's ID.
	 */
	createdAt: Date;

	/**
	 * The name of the role.
	 */
	name: string;

	/**
	 * The colors of the role.
	 */
	colors: RoleColors;

	/**
	 * The role's primary color formatted as a hexadecimal string.
	 */
	readonly hexColor: `#${string}`;

	/**
	 * Whether the role is pinned in the user listing.
	 */
	hoist: boolean;

	/**
	 * Whether the role is managed by an integration.
	 */
	managed: boolean;

	/**
	 * Whether the role is mentionable.
	 */
	mentionable: boolean;

	/**
	 * The icon hash of the role.
	 */
	icon?: string;

	/**
	 * The unicode emoji of the role.
	 */
	unicodeEmoji?: string;

	/**
	 * The position of the role.
	 */
	position: number;

	/**
	 * The permissions of the role, as a {@link PermissionsBitField}.
	 */
	permissions: PermissionsBitField;

	/**
	 * Metadata describing a managed or purchasable role.
	 */
	tags: RoleTags | null;

	/**
	 * The role flags.
	 */
	flags: RoleFlagsBitField;

	/**
	 * Returns the role's JSON-safe stored representation.
	 *
	 * @returns The serialized role.
	 */
	toJSON(): RoleJSON;

	/**
	 * @returns The URL of the role's icon, if it has one.
	 */
	displayIconURL(): string | undefined;

	/**
	 * Compares this role's hierarchy position with another role.
	 *
	 * @param role The role to compare against.
	 * @returns A positive number when this role is higher, a negative number
	 * when it is lower, or zero when both roles are identical.
	 */
	comparePositionTo(role: Role): number;

	/**
	 * Formats the role as a Discord mention.
	 *
	 * @returns A mention for the role.
	 */
	toString(): string;
};

/** The JSON-safe representation returned by {@link Role.toJSON}. */
export type RoleJSON = SerializedStructure<Omit<Role, "guild">>;

/**
 * Metadata attached to a managed or purchasable role.
 */
export type RoleTags = {
	/**
	 * The bot that owns the role.
	 */
	botId: Snowflake | null;

	/**
	 * The integration that owns the role.
	 */
	integrationId: Snowflake | null;

	/**
	 * The subscription listing associated with the role.
	 */
	subscriptionListingId: Snowflake | null;

	/**
	 * Whether this is the guild's premium-subscriber role.
	 */
	premiumSubscriber: boolean;

	/**
	 * Whether this role is available for purchase.
	 */
	availableForPurchase: boolean;

	/**
	 * Whether this is a guild-linked role.
	 */
	guildConnections: boolean;
};

/**
 * The solid or gradient colors configured for a role.
 */
export type RoleColors = {
	/**
	 * The primary color of the role.
	 */
	primary: number;

	/**
	 * The secondary color of the role.
	 */
	secondary: number | null;

	/**
	 * The tertiary color of the role.
	 */
	tertiary: number | null;
};
