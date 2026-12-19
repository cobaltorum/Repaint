import type { GatewayThreadUpdateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Updates a retained thread for later normalized events and REST helpers.
 *
 * @param data The thread-update payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ThreadUpdate(data: GatewayThreadUpdateDispatchData, client: Client) {
	const retained = client.state.channels.peek(data.id);
	const oldThread =
		retained?.isThread() && client.listenerCount(Events.ThreadUpdate) > 0
			? cloneStructure(retained)
			: null;
	const newThread = client.state.channels.upsert(data.id, data);
	if (!newThread.isThread()) throw new TypeError(`Channel ${newThread.id} is not a thread.`);

	return client.emit(Events.ThreadUpdate, oldThread, newThread);
}
