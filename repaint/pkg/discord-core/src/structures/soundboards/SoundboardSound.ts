import type { Snowflake } from "@discordjs/core";
import type { Emoji } from "../emojis/index.js";
import type { User } from "../users/index.js";

/**
 * A sound available on a Discord soundboard.
 */
export type SoundboardSound = {
	/**
	 * The sound ID.
	 */
	id: Snowflake;

	/**
	 * The sound name.
	 */
	name: string;

	/**
	 * The playback volume from zero to one.
	 */
	volume: number;

	/**
	 * The emoji displayed for the sound.
	 */
	emoji: Emoji | null;

	/**
	 * The guild that owns the sound.
	 */
	guildId: Snowflake | null;

	/**
	 * Whether the sound is currently usable.
	 */
	available: boolean;

	/**
	 * The user who created the sound.
	 */
	user: User | null;

	/**
	 * The timestamp encoded in the sound ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the sound ID.
	 */
	createdAt: Date;
};
