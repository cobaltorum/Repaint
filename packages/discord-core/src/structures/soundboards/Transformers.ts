import type { APISoundboardSound } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import { transformEmoji } from "../emojis/index.js";
import type { SoundboardSound } from "./SoundboardSound.js";

/**
 * Transforms a Discord soundboard sound.
 *
 * @param client The client that owns the sound.
 * @param data The raw soundboard sound.
 * @returns The normalized soundboard sound.
 */
export function transformSoundboardSound(
	client: Client,
	data: APISoundboardSound
): SoundboardSound {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.sound_id);

	return {
		id: data.sound_id,
		name: data.name,
		volume: data.volume,
		emoji:
			data.emoji_id || data.emoji_name
				? transformEmoji(
						client,
						{
							id: data.emoji_id,
							name: data.emoji_name
						},
						data.guild_id ?? null
					)
				: null,
		guildId: data.guild_id ?? null,
		available: data.available,
		user: data.user ? client.state.users.upsert(data.user.id, data.user) : null,
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}
