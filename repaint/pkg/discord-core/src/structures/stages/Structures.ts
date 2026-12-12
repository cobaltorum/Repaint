import type { StageInstancePrivacyLevel, Snowflake } from "@discordjs/core";

/**
 * A live stage-channel session.
 */
export type StageInstance = {
	/**
	 * The stage instance ID.
	 */
	id: Snowflake;

	/**
	 * The guild hosting the stage.
	 */
	guildId: Snowflake;

	/**
	 * The channel hosting the stage.
	 */
	channelId: Snowflake;

	/**
	 * The stage topic.
	 */
	topic: string;

	/**
	 * The stage privacy level.
	 */
	privacyLevel: StageInstancePrivacyLevel;

	/**
	 * Whether the stage is hidden from discovery.
	 */
	discoverableDisabled: boolean;

	/**
	 * The scheduled event associated with the stage.
	 */
	guildScheduledEventId: Snowflake | null;
};
