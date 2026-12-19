import type { GuildMessage } from "@repaint/discord-core";

import type { ResponseVariableDefinitions, ResponseVariableValues } from "../Types.js";

/** The automod match data needed to create response variables. */
export interface AutomodVariableSource {
	/** The stable rule identifier. */
	readonly ruleId: string;

	/** The dashboard-facing rule name. */
	readonly ruleName: string;

	/** The message that matched the rule. */
	readonly message: GuildMessage;

	/** The trigger values that caused the rule to match. */
	readonly triggers: readonly {
		/** The configured trigger type. */
		readonly type: string;

		/** A short description of the matched value. */
		readonly value: string;
	}[];
}

/**
 * Variables describing an automod rule match.
 */
export const AutomodVariableDefinitions = {
	automod_rule_id: {
		type: "string",
		description: "The stable ID of the matched automod rule.",
		example: "link-filter"
	},
	automod_rule_name: {
		type: "string",
		description: "The display name of the matched automod rule.",
		example: "Invite Filter"
	},
	automod_trigger_types: {
		type: "string",
		description: "A comma-separated list of the triggers that matched.",
		example: "Regex, MessageSpam"
	},
	automod_matches: {
		type: "string",
		description: "A readable summary of the values that caused the match.",
		example: "Regex: discord\\.gg"
	},
	automod_native_trigger_type: {
		type: "number",
		nullable: true,
		description: "The Discord rule trigger type, or null for advanced rules.",
		example: 1
	},
	automod_native_alert_message_id: {
		type: "string",
		nullable: true,
		description: "Discord's native alert message ID, when the selected action created one.",
		example: "123456789012345678"
	},

	automod_native_action: {
		type: "number",
		nullable: true,
		description:
			"The Discord action type that triggered native follow-up actions, or null for advanced rules.",
		example: 1
	},
	automod_matched_keyword: {
		type: "string",
		nullable: true,
		description: "The keyword reported by Discord for a native rule.",
		example: "blocked"
	},
	automod_matched_content: {
		type: "string",
		nullable: true,
		description: "The matching content reported by Discord for a native rule.",
		example: "blocked text"
	},
	automod_name: {
		type: "string",
		nullable: true,
		description: "The member name a name rule matched, or null for message rules.",
		example: "!!! free nitro"
	},
	message_id: {
		type: "string",
		description: "The ID of the message that matched, or null when Discord blocked it.",
		nullable: true,
		example: "123456789012345678"
	},
	message_channel_id: {
		type: "string",
		description: "The source channel, or null for native rules without a channel.",
		nullable: true,
		example: "123456789012345678"
	},
	message_content: {
		type: "string",
		description: "The content of the message that matched.",
		example: "Join my server at discord.gg/example"
	},
	message_url: {
		type: "string",
		description: "The URL of the message that matched.",
		example: "https://discord.com/channels/123/456/789",
		nullable: true
	},
	message_attachment_count: {
		type: "number",
		description: "The attachment count, or null when a native event does not provide it.",
		nullable: true,
		example: 2
	},
	message_mention_count: {
		type: "number",
		description: "The unique mention count, or null when a native event does not provide it.",
		nullable: true,
		example: 5
	}
} as const satisfies ResponseVariableDefinitions;

/**
 * Runtime variables describing an automod match.
 */
export type AutomodVariables = ResponseVariableValues<typeof AutomodVariableDefinitions>;

/**
 * Creates response variables for an automod match.
 *
 * @param match The matched rule and trigger details.
 * @returns The complete automod response-variable set.
 */
export function createAutomodVariables(match: AutomodVariableSource): AutomodVariables {
	const message = match.message;
	const matchedValues = match.triggers
		.map(trigger => `${trigger.type}: ${trigger.value}`)
		.join("\n");
	const automodMatches =
		matchedValues.length > 1_000 ? `${matchedValues.slice(0, 999)}…` : matchedValues;
	const messageContent =
		message.content.length > 1_000 ? `${message.content.slice(0, 999)}…` : message.content;

	return {
		automod_native_trigger_type: null,
		automod_native_alert_message_id: null,
		automod_native_action: null,
		automod_matched_keyword: null,
		automod_matched_content: null,
		automod_name: null,
		automod_rule_id: match.ruleId,
		automod_rule_name: match.ruleName,
		automod_trigger_types: match.triggers.map(trigger => trigger.type).join(", "),
		automod_matches: automodMatches,
		message_id: message.id,
		message_channel_id: message.channelId,
		message_content: messageContent,
		message_url: message.url,
		message_attachment_count: message.attachments.length,
		message_mention_count:
			new Set(message.mentions.map(user => user.id)).size + message.mentionRoleIds.length
	};
}
