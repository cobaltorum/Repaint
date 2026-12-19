import type { GatewayChannelDeleteDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";

/**
 * Evicts a deleted channel and its dependent retained state.
 *
 * @param data The channel-delete payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ChannelDelete(data: GatewayChannelDeleteDispatchData, client: Client) {
	const channel = client.state.channels.peek(data.id) ?? null;
	client.state.evictChannel(data.id);

	return client.emit(Events.ChannelDelete, channel, data.id);
}
