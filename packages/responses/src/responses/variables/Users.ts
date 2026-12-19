import type { User } from "@repaint/discord-core";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

import { prefixVariableDefinitions } from "./Utils.js";

export const UserVariableDefinitions = {
	id: {
		type: "string",
		description: "The Discord ID of the user.",
		example: "123456789012345678"
	},
	username: {
		type: "string",
		description: "The username of the user.",
		example: "example"
	},
	global_display_name: {
		type: "string",
		description: "The global display name or username of the user.",
		example: "Example"
	},
	discriminator: {
		type: "string",
		description: "The discriminator of the user.",
		example: "0"
	},
	tag: {
		type: "string",
		description: "The Discord tag of the user.",
		example: "example"
	},
	mention: {
		type: "string",
		description: "A Discord mention for the user.",
		example: "<@123456789012345678>"
	},
	global_avatar_url: {
		type: "string",
		description: "The global avatar URL of the user.",
		example: "https://cdn.discordapp.com/avatars/123/avatar.png"
	},
	global_banner_url: {
		type: "string",
		description: "The global banner URL of the user.",
		example: "https://cdn.discordapp.com/banners/123/banner.png",
		nullable: true
	},
	account_created_at: {
		type: "string",
		description: "The ISO timestamp at which the user's Discord account was created.",
		example: "2020-01-01T00:00:00.000Z"
	},
	account_created_timestamp: {
		type: "number",
		description: "The Unix timestamp at which the user's Discord account was created.",
		example: 1_577_836_800
	},
	is_bot: {
		type: "boolean",
		description: "Whether the user is a bot.",
		example: false
	}
} as const satisfies ResponseVariableDefinitions;

/** Variables describing a user targeted by an action. */
export const TargetUserVariableDefinitions = prefixVariableDefinitions(
	"target",
	UserVariableDefinitions
);

/** Variables describing the user who submitted a request. */
export const RequesterUserVariableDefinitions = prefixVariableDefinitions(
	"requester",
	UserVariableDefinitions
);

/** Runtime variables describing a user targeted by an action. */
export type TargetUserVariables = ResponseVariableValues<typeof TargetUserVariableDefinitions>;

/** Runtime variables describing the user who submitted a request. */
export type RequesterUserVariables = ResponseVariableValues<
	typeof RequesterUserVariableDefinitions
>;

/**
 * Creates variables describing a user targeted by an action.
 *
 * @param user The targeted user.
 * @returns Variables prefixed with `target_`.
 */
export function createTargetUserVariables(user: User): TargetUserVariables {
	return createUserVariables("target", user) as TargetUserVariables;
}

/**
 * Creates variables describing the user who submitted a request.
 *
 * @param user The requesting user.
 * @returns Variables prefixed with `requester_`.
 */
export function createRequesterUserVariables(user: User): RequesterUserVariables {
	return createUserVariables("requester", user) as RequesterUserVariables;
}

/**
 * Creates prefixed runtime values for a Discord user.
 *
 * @param prefix The variable-name prefix.
 * @param user The source user.
 * @returns The prefixed response variables.
 */
function createUserVariables(prefix: string, user: User) {
	return {
		[`${prefix}_id`]: user.id,
		[`${prefix}_username`]: user.username,
		[`${prefix}_global_display_name`]: user.displayName,
		[`${prefix}_discriminator`]: user.discriminator,
		[`${prefix}_tag`]: user.tag,
		[`${prefix}_mention`]: user.toString(),
		[`${prefix}_global_avatar_url`]: user.displayAvatarURL(),
		[`${prefix}_global_banner_url`]: user.displayBannerURL(),
		[`${prefix}_account_created_at`]: user.createdAt.toISOString(),
		[`${prefix}_account_created_timestamp`]: Math.floor(user.createdTimestamp / 1_000),
		[`${prefix}_is_bot`]: user.bot
	};
}

/**
 * Creates runtime values for a user under any name prefix, such as `args.user.`.
 *
 * @param prefix The text placed before every variable name, including any separator.
 * @param user The source user.
 * @returns The user's values keyed by prefixed name.
 */
export function createUserVariablesWithPrefix(prefix: string, user: User): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(createUserVariables("", user)).map(([name, value]) => [
			prefix + name.slice(1),
			value
		])
	);
}
