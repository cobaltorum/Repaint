import type { GatewayThreadCreateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";

/**
 * Retains a newly created thread for later normalized events and REST helpers.
 *
 * @param data The thread-create payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ThreadCreate(data: GatewayThreadCreateDispatchData, client: Client) {
	const thread = client.state.channels.upsert(data.id, data);
	if (!thread.isThread()) throw new TypeError(`Channel ${thread.id} is not a thread.`);

	return client.emit(Events.ThreadCreate, thread, data.newly_created === true);
}
