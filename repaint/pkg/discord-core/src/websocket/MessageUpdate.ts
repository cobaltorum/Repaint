import type { GatewayMessageUpdateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Transforms the full gateway update and emits its before-and-after structures.
 *
 * @remarks The new message is complete even when message retention is disabled.
 * Only the previous message depends on whether a cached snapshot exists.
 *
 * @param data The message update gateway payload.
 * @param client The client that received the payload.
 * @returns The pending event listener results.
 */
export default function MessageUpdate(data: GatewayMessageUpdateDispatchData, client: Client) {
	const cached = client.state.messages.peek(data.id);
	const oldMessage =
		cached && client.listenerCount(Events.MessageUpdate) > 0 ? cloneStructure(cached) : null;
	const payload = { ...data, guild_id: data.guild_id ?? null };
	const newMessage = client.state.messages.upsert(data.id, payload);

	return client.emit(Events.MessageUpdate, oldMessage, newMessage);
}
