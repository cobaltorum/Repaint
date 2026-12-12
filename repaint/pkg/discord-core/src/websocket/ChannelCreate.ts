import type { GatewayChannelCreateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";

/**
 * Retains a newly created channel for later normalized events and REST helpers.
 *
 * @param data The channel-create payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ChannelCreate(data: GatewayChannelCreateDispatchData, client: Client) {
	const channel = client.state.channels.upsert(data.id, data);
	return client.emit(Events.ChannelCreate, channel);
}
