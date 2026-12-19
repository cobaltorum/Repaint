import type {
	AutoModerationActionType,
	AutoModerationRuleEventType,
	AutoModerationRuleKeywordPresetType,
	AutoModerationRuleTriggerType,
	Snowflake
} from "@discordjs/core";

/**
 * Additional configuration for an auto-moderation trigger.
 */
export type AutoModerationTriggerMetadata = {
	/**
	 * Keywords searched for by the rule.
	 */
	keywordFilter: string[];

	/**
	 * Discord-provided keyword presets searched by the rule.
	 */
	presets: AutoModerationRuleKeywordPresetType[];

	/**
	 * Words exempt from the rule.
	 */
	allowList: string[];

	/**
	 * Regular expressions evaluated by the rule.
	 */
	regexPatterns: string[];

	/**
	 * The maximum number of mentions allowed by the rule.
	 */
	mentionTotalLimit: number | null;

	/**
	 * Whether mention-raid detection is enabled.
	 */
	mentionRaidProtectionEnabled: boolean;
};

/**
 * Additional configuration for an auto-moderation action.
 */
export type AutoModerationActionMetadata = {
	/**
	 * The channel to which alerts are sent.
	 */
	channelId: Snowflake | null;

	/**
	 * The timeout duration in seconds.
	 */
	durationSeconds: number | null;

	/**
	 * The explanation shown when a message is blocked.
	 */
	customMessage: string | null;
};

/**
 * An action executed when an auto-moderation rule is triggered.
 */
export type AutoModerationAction = {
	/**
	 * The action type.
	 */
	type: AutoModerationActionType;

	/**
	 * The action-specific configuration.
	 */
	metadata: AutoModerationActionMetadata;
};

/**
 * An auto-moderation rule configured in a guild.
 */
export type AutoModerationRule = {
	/**
	 * The rule ID.
	 */
	id: Snowflake;

	/**
	 * The guild containing the rule.
	 */
	guildId: Snowflake;

	/**
	 * The timestamp encoded in the rule ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the rule ID.
	 */
	createdAt: Date;

	/**
	 * The rule name.
	 */
	name: string;

	/**
	 * The user who created the rule.
	 */
	creatorId: Snowflake;

	/**
	 * The event that causes the rule to evaluate.
	 */
	eventType: AutoModerationRuleEventType;

	/**
	 * The trigger used by the rule.
	 */
	triggerType: AutoModerationRuleTriggerType;

	/**
	 * The trigger-specific configuration.
	 */
	triggerMetadata: AutoModerationTriggerMetadata;

	/**
	 * Actions executed by the rule.
	 */
	actions: AutoModerationAction[];

	/**
	 * Whether the rule is enabled.
	 */
	enabled: boolean;

	/**
	 * Role IDs exempt from the rule.
	 */
	exemptRoleIds: Snowflake[];

	/**
	 * Channel IDs exempt from the rule.
	 */
	exemptChannelIds: Snowflake[];
};
