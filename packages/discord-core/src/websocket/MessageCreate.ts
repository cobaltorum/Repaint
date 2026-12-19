import type { GatewayMessageCreateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";

/**
 * Retains and emits a newly created message.
 *
 * @param data The message create gateway payload.
 * @param client The client that received the payload.
 * @returns The pending event listener results.
 */
export default function MessageCreate(data: GatewayMessageCreateDispatchData, client: Client) {
	const message = client.state.messages.upsert(data.id, {
		...data,
		guild_id: data.guild_id ?? null
	});

	return client.emit(Events.MessageCreate, message);
}
