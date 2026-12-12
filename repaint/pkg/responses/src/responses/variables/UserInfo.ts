import type { Ban, Member } from "@repaint/discord-core";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

/** Variables describing a user's guild-specific information and ban status. */
export const UserInfoVariableDefinitions = {
	target_is_member: {
		type: "boolean",
		description: "Whether the target is currently a member of the server.",
		example: true
	},
	target_member_display_name: {
		type: "string",
		description: "The target's display name in the server.",
		example: "Example",
		nullable: true
	},
	target_member_nickname: {
		type: "string",
		description: "The target's nickname in the server.",
		example: "Example",
		nullable: true
	},
	target_member_avatar_url: {
		type: "string",
		description: "The target's server avatar URL, or their global avatar URL as a fallback.",
		example: "https://cdn.discordapp.com/guilds/123/users/456/avatars/avatar.png",
		nullable: true
	},
	target_member_banner_url: {
		type: "string",
		description: "The target's server banner URL.",
		example: "https://cdn.discordapp.com/guilds/123/users/456/banners/banner.png",
		nullable: true
	},
	target_member_joined_at: {
		type: "string",
		description: "The ISO timestamp at which the target joined the server.",
		example: "2024-01-01T00:00:00.000Z",
		nullable: true
	},
	target_member_joined_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the target joined the server.",
		example: 1_704_067_200,
		nullable: true
	},
	target_member_highest_role_id: {
		type: "string",
		description: "The Discord ID of the target's highest cached role.",
		example: "123456789012345678",
		nullable: true
	},
	target_member_highest_role_name: {
		type: "string",
		description: "The name of the target's highest cached role.",
		example: "Moderator",
		nullable: true
	},
	target_member_role_count: {
		type: "number",
		description: "The number of roles assigned to the target.",
		example: 4,
		nullable: true
	},
	target_member_timeout_expires_at: {
		type: "string",
		description: "The ISO timestamp at which the target's active timeout expires.",
		example: "2026-10-19T20:00:00.000Z",
		nullable: true
	},
	target_member_timeout_expires_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the target's active timeout expires.",
		example: 1_792_438_400,
		nullable: true
	},
	target_member_is_timed_out: {
		type: "boolean",
		description: "Whether the target currently has an active timeout.",
		example: false
	},
	target_is_banned: {
		type: "boolean",
		description: "Whether the target is currently banned from the server.",
		example: false
	},
	target_ban_reason: {
		type: "string",
		description: "The audit-log reason attached to the target's ban.",
		example: "Repeatedly breaking server rules.",
		nullable: true
	}
} as const satisfies ResponseVariableDefinitions;

/** Runtime variables describing a user's guild-specific information and ban status. */
export type UserInfoVariables = ResponseVariableValues<typeof UserInfoVariableDefinitions>;

/**
 * Creates guild-specific user-information response variables.
 *
 * @param member The target's guild member, when they are still in the server.
 * @param ban The target's guild ban, when they are currently banned.
 * @returns Variables describing the target's membership, timeout, roles, and ban.
 */
export function createUserInfoVariables(member: Member | null, ban: Ban | null): UserInfoVariables {
	const joinedAt = member?.joinedAt ?? null;
	const timeout = member?.communicationDisabledUntil ?? null;
	const isTimedOut = timeout !== null && timeout.getTime() > Date.now();
	const highestRole = member?.highestRole ?? null;

	return {
		target_is_member: member !== null,
		target_member_display_name: member?.displayName ?? null,
		target_member_nickname: member?.nickname ?? null,
		target_member_avatar_url: member?.displayAvatarURL() ?? null,
		target_member_banner_url: member?.displayBannerURL() ?? null,
		target_member_joined_at: joinedAt?.toISOString() ?? null,
		target_member_joined_timestamp: joinedAt ? Math.floor(joinedAt.getTime() / 1_000) : null,
		target_member_highest_role_id: highestRole?.id ?? null,
		target_member_highest_role_name: highestRole?.name ?? null,
		target_member_role_count: member?.roles.length ?? null,
		target_member_timeout_expires_at: isTimedOut ? timeout.toISOString() : null,
		target_member_timeout_expires_timestamp: isTimedOut
			? Math.floor(timeout.getTime() / 1_000)
			: null,
		target_member_is_timed_out: isTimedOut,
		target_is_banned: ban !== null,
		target_ban_reason: ban?.reason ?? null
	};
}
