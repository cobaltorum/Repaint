import type { Snowflake } from "@discordjs/core";
import type { Member } from "../guilds/index.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * A user's current connection state in a Discord voice channel.
 */
export type VoiceState = SerializableStructure & {
	/**
	 * The guild containing the voice connection.
	 */
	guildId: Snowflake | null;

	/**
	 * The connected channel, or `null` when the user disconnected.
	 */
	channelId: Snowflake | null;

	/**
	 * The ID of the user represented by this state.
	 */
	userId: Snowflake;

	/**
	 * The guild member included with the state, when available.
	 */
	member: Member | null;

	/**
	 * The voice gateway session identifier.
	 */
	sessionId: string;

	/**
	 * Whether the server has deafened the user.
	 */
	deaf: boolean;

	/**
	 * Whether the server has muted the user.
	 */
	mute: boolean;

	/**
	 * Whether the user has locally deafened themselves.
	 */
	selfDeaf: boolean;

	/**
	 * Whether the user has locally muted themselves.
	 */
	selfMute: boolean;

	/**
	 * Whether the user is streaming with Go Live.
	 */
	selfStream: boolean;

	/**
	 * Whether the user has enabled video.
	 */
	selfVideo: boolean;

	/**
	 * Whether the current user suppresses this user in a stage channel.
	 */
	suppress: boolean;

	/**
	 * The time at which the user requested to speak, in milliseconds.
	 */
	requestToSpeakTimestamp: number | null;

	/**
	 * The date at which the user requested to speak.
	 */
	requestToSpeakAt: Date | null;
};

/** The JSON-safe representation returned by {@link VoiceState.toJSON}. */
export type VoiceStateJSON = SerializedStructure<VoiceState>;
