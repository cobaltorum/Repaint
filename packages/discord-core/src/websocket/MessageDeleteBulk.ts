import type { GatewayMessageDeleteBulkDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import type { Message } from "../structures/messages/index.js";

/**
 * Evicts and emits a group of deleted messages.
 *
 * @param data The bulk message delete gateway payload.
 * @param client The client that received the payload.
 * @returns The pending event listener results.
 */
export default function MessageDeleteBulk(
	data: GatewayMessageDeleteBulkDispatchData,
	client: Client
) {
	const messages: Message[] = [];

	for (const id of data.ids) {
		const message = client.state.messages.peek(id);

		if (message) messages.push(message);
		client.state.messages.delete(id);
	}

	return client.emit(
		Events.MessageDeleteBulk,
		messages,
		data.channel_id,
		data.ids,
		data.guild_id ?? null
	);
}
