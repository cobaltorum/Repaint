import type { Snowflake } from "@discordjs/core";
import type { GuildMemberFlagsBitField, PermissionsBitField } from "../bitfields/index.js";
import type { AvatarDecorationData, User, UserCollectibles } from "../users/index.js";
import type { GuildChannel } from "../channels/index.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

import type { Role } from "./Role.js";

/**
 * A user's membership in a guild.
 */
export type Member = SerializableStructure & {
	/**
	 * The id of the member.
	 */
	id: Snowflake;

	/**
	 * The id of the guild the member belongs to.
	 */
	guildId: Snowflake;

	/**
	 * The user associated with the member.
	 */
	user: User;

	/**
	 * The guild avatar hash of the member.
	 */
	avatar?: string;

	/**
	 * The guild banner hash of the member.
	 */
	banner?: string;

	/**
	 * The member's guild avatar decoration.
	 */
	avatarDecorationData: AvatarDecorationData | null;

	/**
	 * The member's guild-specific collectibles.
	 */
	collectibles: UserCollectibles | null;

	/**
	 * The nickname of the member.
	 */
	nickname: string | null;

	/**
	 * The member's nickname, global display name, or username.
	 */
	displayName: string;

	/**
	 * The roles of the member.
	 */
	roles: Snowflake[];

	/**
	 * The member's highest cached role according to Discord's role hierarchy.
	 */
	highestRole: Role | null;

	/**
	 * The primary color of the member's highest cached colored role.
	 */
	displayColor: number;

	/**
	 * The hexadecimal color of the member's highest cached colored role.
	 */
	displayHexColor: `#${string}`;

	/**
	 * The date of when the member joined the guild.
	 */
	joinedAt?: Date;

	/**
	 * The date of when the member started boosting the guild.
	 */
	premiumSince?: Date;

	/**
	 * The date of when the member's timeout will end.
	 */
	communicationDisabledUntil?: Date;

	/**
	 * Whether the member is deafened in voice channels, or undefined when unknown.
	 */
	deaf?: boolean;

	/**
	 * Whether the member is muted in voice channels, or undefined when unknown.
	 */
	mute?: boolean;

	/**
	 * Whether the member is pending verification in the guild.
	 */
	pending: boolean;

	/**
	 * The flags of the member.
	 */
	flags: GuildMemberFlagsBitField;

	/**
	 * The permissions granted to this member by the guild's cached roles.
	 */
	permissions: PermissionsBitField;

	/**
	 * Returns the member's JSON-safe stored representation.
	 *
	 * @returns The serialized member.
	 */
	toJSON(): MemberJSON;

	/**
	 * Resolves this member's effective permissions in a guild channel.
	 *
	 * @param channel The channel in which to resolve permissions.
	 * @returns The member's effective channel permissions.
	 */
	permissionsIn(channel: GuildChannel): PermissionsBitField;

	/**
	 * @returns The member's guild avatar URL, or their user avatar URL when they
	 * do not have a guild avatar.
	 */
	displayAvatarURL(): string;

	/**
	 * @returns The URL of the member's guild banner.
	 */
	displayBannerURL(): string | undefined;

	/**
	 * Formats the member as a Discord user mention.
	 *
	 * @returns A mention for the member.
	 */
	toString(): string;
};

/** The JSON-safe representation returned by {@link Member.toJSON}. */
export type MemberJSON = SerializedStructure<Omit<Member, "highestRole" | "permissions">>;
