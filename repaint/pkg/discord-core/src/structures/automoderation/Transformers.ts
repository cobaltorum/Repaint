import type {
	APIAutoModerationAction,
	APIAutoModerationActionMetadata,
	APIAutoModerationRule,
	APIAutoModerationRuleTriggerMetadata
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type {
	AutoModerationAction,
	AutoModerationActionMetadata,
	AutoModerationRule,
	AutoModerationTriggerMetadata
} from "./Structures.js";

/**
 * Transforms auto-moderation trigger metadata.
 *
 * @param data The raw trigger metadata.
 * @returns The normalized trigger metadata.
 */
export function transformAutoModerationTriggerMetadata(
	data: APIAutoModerationRuleTriggerMetadata
): AutoModerationTriggerMetadata {
	return {
		keywordFilter: data.keyword_filter ?? [],
		presets: data.presets ?? [],
		allowList: data.allow_list ?? [],
		regexPatterns: data.regex_patterns ?? [],
		mentionTotalLimit: data.mention_total_limit ?? null,
		mentionRaidProtectionEnabled: data.mention_raid_protection_enabled ?? false
	};
}

/**
 * Transforms auto-moderation action metadata.
 *
 * @param data The raw action metadata, when supplied.
 * @returns The normalized action metadata.
 */
export function transformAutoModerationActionMetadata(
	data?: APIAutoModerationActionMetadata
): AutoModerationActionMetadata {
	return {
		channelId: data?.channel_id ?? null,
		durationSeconds: data?.duration_seconds ?? null,
		customMessage: data?.custom_message ?? null
	};
}

/**
 * Transforms an auto-moderation action.
 *
 * @param data The raw action.
 * @returns The normalized action.
 */
export function transformAutoModerationAction(data: APIAutoModerationAction): AutoModerationAction {
	return {
		type: data.type,
		metadata: transformAutoModerationActionMetadata(data.metadata)
	};
}

/**
 * Transforms an auto-moderation rule.
 *
 * @param data The raw rule.
 * @returns The normalized rule.
 */
export function transformAutoModerationRule(data: APIAutoModerationRule): AutoModerationRule {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		guildId: data.guild_id,
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		name: data.name,
		creatorId: data.creator_id,
		eventType: data.event_type,
		triggerType: data.trigger_type,
		triggerMetadata: transformAutoModerationTriggerMetadata(data.trigger_metadata),
		actions: data.actions.map(transformAutoModerationAction),
		enabled: data.enabled,
		exemptRoleIds: data.exempt_roles,
		exemptChannelIds: data.exempt_channels
	};
}
