import type { Member, User } from "@repaint/discord-core";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

import { prefixVariableDefinitions } from "./Utils.js";

export const MemberVariableDefinitions = {
	id: {
		type: "string",
		description: "The Discord user ID of the member.",
		example: "123456789012345678"
	},
	username: {
		type: "string",
		description: "The username of the member.",
		example: "example"
	},
	global_display_name: {
		type: "string",
		description: "The global display name or username of the member.",
		example: "Example"
	},
	display_name: {
		type: "string",
		description: "The guild display name of the member.",
		example: "Example"
	},
	discriminator: {
		type: "string",
		description: "The discriminator of the member.",
		example: "0"
	},
	tag: {
		type: "string",
		description: "The Discord tag of the member.",
		example: "example"
	},
	mention: {
		type: "string",
		description: "A Discord mention for the member.",
		example: "<@123456789012345678>"
	},
	avatar_url: {
		type: "string",
		description:
			"The guild avatar URL of the member, or their global avatar URL as a fallback.",
		example: "https://cdn.discordapp.com/guilds/123/users/456/avatars/avatar.png"
	},
	banner_url: {
		type: "string",
		description: "The guild banner URL of the member.",
		example: "https://cdn.discordapp.com/guilds/123/users/456/banners/banner.png",
		nullable: true
	},
	global_avatar_url: {
		type: "string",
		description: "The global avatar URL of the member.",
		example: "https://cdn.discordapp.com/avatars/456/avatar.png"
	},
	global_banner_url: {
		type: "string",
		description: "The global banner URL of the member.",
		example: "https://cdn.discordapp.com/banners/456/banner.png",
		nullable: true
	},
	nickname: {
		type: "string",
		description: "The guild nickname of the member.",
		example: "Example",
		nullable: true
	},
	account_created_at: {
		type: "string",
		description: "The ISO timestamp at which the member's Discord account was created.",
		example: "2020-01-01T00:00:00.000Z"
	},
	account_created_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the member's Discord account was created.",
		example: 1_577_836_800
	},
	joined_at: {
		type: "string",
		description: "The ISO timestamp at which the member joined the guild.",
		example: "2024-01-01T00:00:00.000Z",
		nullable: true
	},
	joined_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the member joined the guild.",
		example: 1_704_067_200,
		nullable: true
	},
	highest_role_id: {
		type: "string",
		description: "The Discord ID of the member's highest cached role.",
		example: "123456789012345678",
		nullable: true
	},
	highest_role_name: {
		type: "string",
		description: "The name of the member's highest cached role.",
		example: "Moderator",
		nullable: true
	},
	highest_role_position: {
		type: "number",
		description: "The position of the member's highest cached role.",
		example: 10,
		nullable: true
	},
	highest_role_color: {
		type: "number",
		description: "The numeric color of the member's highest cached role.",
		example: 5_790_262,
		nullable: true
	},
	highest_role_hex_color: {
		type: "string",
		description: "The hexadecimal color of the member's highest cached role.",
		example: "#5865F2",
		nullable: true
	},
	role_count: {
		type: "number",
		description: "The number of roles assigned to the member.",
		example: 4
	},
	communication_disabled_until: {
		type: "string",
		description: "The ISO timestamp at which the member's timeout ends.",
		example: "2026-10-11T00:00:00.000Z",
		nullable: true
	},
	communication_disabled_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the member's timeout ends.",
		example: 1_791_676_800,
		nullable: true
	},
	is_timed_out: {
		type: "boolean",
		description: "Whether the member currently has an active timeout.",
		example: false
	},
	premium_since: {
		type: "string",
		description: "The ISO timestamp at which the member started boosting the guild.",
		example: "2025-01-01T00:00:00.000Z",
		nullable: true
	},
	is_bot: {
		type: "boolean",
		description: "Whether the member is a bot user.",
		example: false
	}
} as const satisfies ResponseVariableDefinitions;

/** Variables describing the member who executed an action. */
export const ExecutorMemberVariableDefinitions = prefixVariableDefinitions(
	"executor",
	MemberVariableDefinitions
);

/** Variables describing the member targeted by an action. */
export const TargetMemberVariableDefinitions = prefixVariableDefinitions(
	"target",
	MemberVariableDefinitions
);

/** Variables describing the member who reviewed a request. */
export const ReviewerMemberVariableDefinitions = prefixVariableDefinitions(
	"reviewer",
	MemberVariableDefinitions
);

/** Runtime variables describing the member who executed an action. */
export type ExecutorMemberVariables = ResponseVariableValues<
	typeof ExecutorMemberVariableDefinitions
>;

/** Runtime variables describing the member targeted by an action. */
export type TargetMemberVariables = ResponseVariableValues<typeof TargetMemberVariableDefinitions>;

/** Runtime variables describing the member who reviewed a request. */
export type ReviewerMemberVariables = ResponseVariableValues<
	typeof ReviewerMemberVariableDefinitions
>;

/**
 * Creates variables describing the member who executed an action.
 *
 * @param member The executing member, or their user when guild data is unavailable.
 * @returns Variables prefixed with `executor_`.
 */
export function createExecutorMemberVariables(member: Member | User): ExecutorMemberVariables {
	return createMemberVariables("executor", member) as ExecutorMemberVariables;
}

/**
 * Creates variables describing the member targeted by an action.
 *
 * @param member The targeted member, or their user when guild data is unavailable.
 * @returns Variables prefixed with `target_`.
 */
export function createTargetMemberVariables(member: Member | User): TargetMemberVariables {
	return createMemberVariables("target", member) as TargetMemberVariables;
}

/**
 * Creates variables describing a member who reviewed a request.
 *
 * @param member The reviewing member, or their user when guild data is unavailable.
 * @returns Variables prefixed with `reviewer_`.
 */
export function createReviewerMemberVariables(member: Member | User): ReviewerMemberVariables {
	return createMemberVariables("reviewer", member) as ReviewerMemberVariables;
}

/**
 * Creates prefixed runtime values for a guild member.
 *
 * @param prefix The variable-name prefix.
 * @param member The source member, or a user used to provide nullable member defaults.
 * @returns The prefixed response variables.
 */
function createMemberVariables(prefix: string, member: Member | User) {
	const isMember = "guildId" in member;
	const user = isMember ? member.user : member;
	const joinedAt = isMember ? (member.joinedAt ?? null) : null;
	const timeout = isMember ? (member.communicationDisabledUntil ?? null) : null;
	const highestRole = isMember ? member.highestRole : null;

	return {
		[`${prefix}_id`]: user.id,
		[`${prefix}_username`]: user.username,
		[`${prefix}_global_display_name`]: user.displayName,
		[`${prefix}_display_name`]: isMember ? member.displayName : user.displayName,
		[`${prefix}_discriminator`]: user.discriminator,
		[`${prefix}_tag`]: user.tag,
		[`${prefix}_mention`]: user.toString(),
		[`${prefix}_avatar_url`]: isMember ? member.displayAvatarURL() : user.displayAvatarURL(),
		[`${prefix}_banner_url`]: isMember ? (member.displayBannerURL() ?? null) : null,
		[`${prefix}_global_avatar_url`]: user.displayAvatarURL(),
		[`${prefix}_global_banner_url`]: user.displayBannerURL(),
		[`${prefix}_nickname`]: isMember ? member.nickname : null,
		[`${prefix}_account_created_at`]: user.createdAt.toISOString(),
		[`${prefix}_account_created_timestamp`]: Math.floor(user.createdTimestamp / 1_000),
		[`${prefix}_joined_at`]: joinedAt?.toISOString() ?? null,
		[`${prefix}_joined_timestamp`]: joinedAt ? Math.floor(joinedAt.getTime() / 1_000) : null,
		[`${prefix}_highest_role_id`]: highestRole?.id ?? null,
		[`${prefix}_highest_role_name`]: highestRole?.name ?? null,
		[`${prefix}_highest_role_position`]: highestRole?.position ?? null,
		[`${prefix}_highest_role_color`]: highestRole?.colors.primary ?? null,
		[`${prefix}_highest_role_hex_color`]: highestRole?.hexColor ?? null,
		[`${prefix}_role_count`]: isMember ? member.roles.length : 0,
		[`${prefix}_communication_disabled_until`]: timeout?.toISOString() ?? null,
		[`${prefix}_communication_disabled_timestamp`]: timeout
			? Math.floor(timeout.getTime() / 1_000)
			: null,
		[`${prefix}_is_timed_out`]: timeout !== null && timeout.getTime() > Date.now(),
		[`${prefix}_premium_since`]: isMember
			? (member.premiumSince?.toISOString() ?? null)
			: null,
		[`${prefix}_is_bot`]: user.bot
	};
}

/**
 * Creates runtime values for a member under any name prefix, such as `args.user.`.
 *
 * @param prefix The text placed before every variable name, including any separator.
 * @param member The source member, or a user used to provide nullable member defaults.
 * @returns The member's values keyed by prefixed name.
 */
export function createMemberVariablesWithPrefix(
	prefix: string,
	member: Member | User
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(createMemberVariables("", member)).map(([name, value]) => [
			prefix + name.slice(1),
			value
		])
	);
}
