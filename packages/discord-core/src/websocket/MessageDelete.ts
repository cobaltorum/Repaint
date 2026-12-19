import type { GatewayMessageDeleteDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";

/**
 * Evicts and emits a deleted message.
 *
 * @param data The message delete gateway payload.
 * @param client The client that received the payload.
 * @returns The pending event listener results.
 */
export default function MessageDelete(data: GatewayMessageDeleteDispatchData, client: Client) {
	const message = client.state.messages.peek(data.id) ?? null;
	client.state.messages.delete(data.id);

	return client.emit(
		Events.MessageDelete,
		message,
		data.channel_id,
		data.id,
		data.guild_id ?? null
	);
}
