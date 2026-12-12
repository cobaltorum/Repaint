import type { GatewayChannelUpdateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Updates a retained channel for later normalized events and REST helpers.
 *
 * @param data The channel-update payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ChannelUpdate(data: GatewayChannelUpdateDispatchData, client: Client) {
	const retained = client.state.channels.peek(data.id);
	const oldChannel =
		retained && client.listenerCount(Events.ChannelUpdate) > 0
			? cloneStructure(retained)
			: null;
	const newChannel = client.state.channels.upsert(data.id, data);

	return client.emit(Events.ChannelUpdate, oldChannel, newChannel);
}
