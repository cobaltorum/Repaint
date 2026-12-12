import type { APIStageInstance } from "@discordjs/core";
import type { StageInstance } from "./Structures.js";

/**
 * Transforms a live Discord stage instance.
 *
 * @param data The raw stage instance.
 * @returns The normalized stage instance.
 */
export function transformStageInstance(data: APIStageInstance): StageInstance {
	return {
		id: data.id,
		guildId: data.guild_id,
		channelId: data.channel_id,
		topic: data.topic,
		privacyLevel: data.privacy_level,
		discoverableDisabled: data.discoverable_disabled,
		guildScheduledEventId: data.guild_scheduled_event_id ?? null
	};
}
