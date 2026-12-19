import type { PresenceUpdateReceiveStatus, Snowflake } from "@discordjs/core";
import type { User } from "../users/index.js";
import type { Activity, PresenceClientStatus } from "./Components.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * A user's presence within one guild.
 */
export type Presence = SerializableStructure & {
	/**
	 * The guild in which this presence applies.
	 */
	guildId: Snowflake;

	/**
	 * The ID of the user represented by this presence.
	 */
	userId: Snowflake;

	/**
	 * The cached user, or `null` when Client has not received a complete user.
	 */
	user: User | null;

	/**
	 * The user's overall status.
	 */
	status: PresenceUpdateReceiveStatus;

	/**
	 * The activities currently displayed by the user.
	 */
	activities: Activity[];

	/**
	 * The user's status on each Discord client platform.
	 */
	clientStatus: PresenceClientStatus;
};

/** The JSON-safe representation returned by {@link Presence.toJSON}. */
export type PresenceJSON = SerializedStructure<Presence>;
