import type { Snowflake } from "@discordjs/core";
import type { Guild, User } from "@repaint/discord-core";
import type { ResponseVariableDefinitions } from "./Types.js";

export {
	createExecutorMemberVariables,
	createReviewerMemberVariables,
	createTargetMemberVariables,
	ExecutorMemberVariableDefinitions,
	ReviewerMemberVariableDefinitions,
	TargetMemberVariableDefinitions,
	type ExecutorMemberVariables,
	type ReviewerMemberVariables,
	type TargetMemberVariables
} from "./variables/Members.js";

export {
	createRequesterUserVariables,
	createTargetUserVariables,
	RequesterUserVariableDefinitions,
	TargetUserVariableDefinitions,
	type RequesterUserVariables,
	type TargetUserVariables
} from "./variables/Users.js";

export {
	createAutomodVariables,
	AutomodVariableDefinitions,
	type AutomodVariables
} from "./variables/Automod.js";

export {
	createBanRequestVariables,
	BanRequestVariableDefinitions,
	type BanRequestVariables
} from "./variables/BanRequests.js";

export {
	createMessageReportVariables,
	MessageReportVariableDefinitions,
	type MessageReportVariables
} from "./variables/MessageReports.js";

export {
	createInfractionVariables,
	type InfractionListEntryVariables,
	InfractionListVariableDefinitions,
	InfractionVariableDefinitions,
	type InfractionListVariables,
	type InfractionVariables
} from "./variables/Infractions.js";

export {
	createEvidenceListVariables,
	EvidenceAddedVariableDefinitions,
	EvidenceDeletedVariableDefinitions,
	EvidenceItemVariableDefinitions,
	InfractionEvidenceVariableDefinitions,
	LISTED_EVIDENCE_LIMIT,
	type EvidenceItemVariables
} from "./variables/Evidence.js";

export {
	createUserInfoVariables,
	UserInfoVariableDefinitions,
	type UserInfoVariables
} from "./variables/UserInfo.js";

/** Variables automatically available to every configurable response. */
export const CommonResponseVariableDefinitions = {
	response_key: {
		type: "string",
		description: "The stable key of the response being rendered.",
		example: "mute.done"
	},
	response_namespace: {
		type: "string",
		description: "The portion of the response key before its first period.",
		example: "mute"
	},
	guild_id: {
		type: "string",
		description: "The Discord ID of the server.",
		example: "123456789012345678"
	},
	guild_name: {
		type: "string",
		description: "The name of the server.",
		example: "Example Server",
		nullable: true
	},
	guild_description: {
		type: "string",
		description: "The server description.",
		example: "A friendly community server.",
		nullable: true
	},
	guild_owner_id: {
		type: "string",
		description: "The Discord ID of the server owner.",
		example: "123456789012345678",
		nullable: true
	},
	guild_icon_url: {
		type: "string",
		description: "The URL of the server icon.",
		example: "https://cdn.discordapp.com/icons/123/icon.png",
		nullable: true
	},
	guild_banner_url: {
		type: "string",
		description: "The URL of the server banner.",
		example: "https://cdn.discordapp.com/banners/123/banner.png",
		nullable: true
	},
	guild_member_count: {
		type: "number",
		description: "The approximate number of members in the server.",
		example: 1_024,
		nullable: true
	},
	guild_boost_count: {
		type: "number",
		description: "The number of active server boosts.",
		example: 14,
		nullable: true
	},
	guild_boost_level: {
		type: "number",
		description: "The server's current boost level.",
		example: 2,
		nullable: true
	},
	guild_locale: {
		type: "string",
		description: "The server's preferred Discord locale.",
		example: "en-US",
		nullable: true
	},
	guild_rules_channel_id: {
		type: "string",
		description: "The Discord ID of the server's rules channel.",
		example: "123456789012345678",
		nullable: true
	},
	guild_system_channel_id: {
		type: "string",
		description: "The Discord ID of the server's system channel.",
		example: "123456789012345678",
		nullable: true
	},
	bot_id: {
		type: "string",
		description: "The Discord ID of Repaint's bot user.",
		example: "123456789012345678"
	},
	bot_username: {
		type: "string",
		description: "The username of Repaint's bot user.",
		example: "Repaint"
	},
	bot_display_name: {
		type: "string",
		description: "The display name of Repaint's bot user.",
		example: "Repaint"
	},
	bot_mention: {
		type: "string",
		description: "A Discord mention for Repaint's bot user.",
		example: "<@123456789012345678>"
	},
	bot_avatar_url: {
		type: "string",
		description: "The avatar URL of Repaint's bot user.",
		example: "https://cdn.discordapp.com/avatars/123/avatar.png"
	},
	bot_banner_url: {
		type: "string",
		description: "The banner URL of Repaint's bot user.",
		example: "https://cdn.discordapp.com/banners/123/banner.png",
		nullable: true
	},
	current_timestamp: {
		type: "string",
		description: "The ISO timestamp at which the response is rendered.",
		example: "2026-10-10T20:00:00.000Z"
	},
	current_unix_timestamp: {
		type: "number",
		description: "The Unix timestamp in seconds at which the response is rendered.",
		example: 1_791_662_400
	},
	command_usage: {
		type: "string",
		description:
			"How to use the command being run, one form per line, in the way it was run: with the prefix or as a slash command. Null outside a command.",
		example: "!warn <target> [reason] [--evidence <value>]",
		nullable: true
	},
	command_help: {
		type: "string",
		description:
			"The help command for the command being run, such as `!help warn`. Null outside a command.",
		example: "!help warn",
		nullable: true
	}
} as const satisfies ResponseVariableDefinitions;

/** Runtime values automatically merged into every rendered response. */
export interface CommonResponseVariables {
	/** The stable response key. */
	readonly response_key: string;
	/** The response key namespace. */
	readonly response_namespace: string;
	/** The guild ID. */
	readonly guild_id: Snowflake;
	/** The guild name. */
	readonly guild_name: string | null;
	/** The guild description. */
	readonly guild_description: string | null;
	/** The guild owner's ID. */
	readonly guild_owner_id: Snowflake | null;
	/** The guild icon URL. */
	readonly guild_icon_url: string | null;
	/** The guild banner URL. */
	readonly guild_banner_url: string | null;
	/** The approximate guild member count. */
	readonly guild_member_count: number | null;
	/** The active guild boost count. */
	readonly guild_boost_count: number | null;
	/** The guild boost level. */
	readonly guild_boost_level: number | null;
	/** The guild's preferred locale. */
	readonly guild_locale: string | null;
	/** The guild rules-channel ID. */
	readonly guild_rules_channel_id: Snowflake | null;
	/** The guild system-channel ID. */
	readonly guild_system_channel_id: Snowflake | null;
	/** The bot user's ID. */
	readonly bot_id: Snowflake;
	/** The bot user's username. */
	readonly bot_username: string;
	/** The bot user's display name. */
	readonly bot_display_name: string;
	/** A mention for the bot user. */
	readonly bot_mention: string;
	/** The bot user's avatar URL. */
	readonly bot_avatar_url: string;
	/** The bot user's banner URL. */
	readonly bot_banner_url: string | null;
	/** The current ISO timestamp. */
	readonly current_timestamp: string;
	/** The current Unix timestamp in seconds. */
	readonly current_unix_timestamp: number;
	/** How to use the command being run, or null outside a command. */
	readonly command_usage: string | null;
	/** The help command for the command being run, or null outside a command. */
	readonly command_help: string | null;
}

/**
 * Creates the variables automatically supplied to every response.
 *
 * @param guildId The guild configuration's Discord ID.
 * @param guild The retained guild structure, when available.
 * @param bot The current bot user.
 * @param responseKey The stable response key being rendered.
 * @returns The complete common response-variable set.
 */
export function createCommonResponseVariables(
	guildId: Snowflake,
	guild: Guild | null,
	bot: User,
	responseKey: string
): CommonResponseVariables {
	const now = new Date();

	return {
		response_key: responseKey,
		response_namespace: responseKey.split(".", 1)[0] ?? responseKey,
		guild_id: guildId,
		guild_name: guild?.name ?? null,
		guild_description: guild?.description ?? null,
		guild_owner_id: guild?.ownerId ?? null,
		guild_icon_url: guild?.displayIconURL() ?? null,
		guild_banner_url: guild?.displayBannerURL() ?? null,
		guild_member_count: guild?.approximateMemberCount ?? null,
		guild_boost_count: guild?.premiumSubscriptionCount ?? null,
		guild_boost_level: guild?.premiumTier ?? null,
		guild_locale: guild?.preferredLocale ?? null,
		guild_rules_channel_id: guild?.rulesChannelId ?? null,
		guild_system_channel_id: guild?.systemChannelId ?? null,
		bot_id: bot.id,
		bot_username: bot.username,
		bot_display_name: bot.displayName,
		bot_mention: bot.toString(),
		bot_avatar_url: bot.displayAvatarURL(),
		bot_banner_url: bot.displayBannerURL(),
		current_timestamp: now.toISOString(),
		current_unix_timestamp: Math.floor(now.getTime() / 1_000),
		// The bot fills these in while a command runs.
		command_usage: null,
		command_help: null
	};
}
