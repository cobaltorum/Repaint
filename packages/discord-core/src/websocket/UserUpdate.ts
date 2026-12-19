import type { GatewayUserUpdateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Updates the retained current user structure.
 *
 * @param data The user-update payload received from Discord.
 * @param client The client that received the payload.
 */
export default function UserUpdate(data: GatewayUserUpdateDispatchData, client: Client) {
	const retained = client.state.users.peek(data.id);
	const oldUser =
		retained && client.listenerCount(Events.UserUpdate) > 0 ? cloneStructure(retained) : null;
	const newUser = client.state.users.upsert(data.id, data);

	return client.emit(Events.UserUpdate, oldUser, newUser);
}
