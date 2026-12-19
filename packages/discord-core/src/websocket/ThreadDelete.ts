import type { GatewayThreadDeleteDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";

/**
 * Evicts a deleted thread and its retained messages.
 *
 * @param data The thread-delete payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ThreadDelete(data: GatewayThreadDeleteDispatchData, client: Client) {
	const retained = client.state.channels.peek(data.id);
	const thread = retained?.isThread() ? retained : null;
	client.state.evictChannel(data.id);

	return client.emit(Events.ThreadDelete, thread, data.id);
}
