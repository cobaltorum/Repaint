import type { GatewayPresenceUpdateDispatchData, Snowflake } from "@discordjs/core";
import type Client from "../Client.js";
import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";
import { isCompleteUserPayload } from "../structures/users/index.js";

/**
 * Updates a user's cached presence and emits its previous and current values.
 *
 * @param data The presence update received from Discord.
 * @param client The client that received the update.
 * @returns The pending event listener results.
 */
export default function PresenceUpdate(data: GatewayPresenceUpdateDispatchData, client: Client) {
	const key: `${Snowflake}:${Snowflake}` = `${data.guild_id}:${data.user.id}`;
	const cached = client.state.presences.peek(key);
	const oldPresence =
		cached && client.listenerCount(Events.PresenceUpdate) > 0 ? cloneStructure(cached) : null;

	const user = client.state.users.patch(data.user.id, data.user);
	if (!user && isCompleteUserPayload(data.user)) {
		client.state.users.upsert(data.user.id, data.user);
	}

	const newPresence = client.state.presences.upsert(key, data);

	return client.emit(Events.PresenceUpdate, oldPresence, newPresence);
}
