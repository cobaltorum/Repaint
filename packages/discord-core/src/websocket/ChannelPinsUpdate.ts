import type { GatewayChannelPinsUpdateDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import { patchStructure } from "../structures/Utils.js";

/**
 * Updates the last-pin timestamp of a retained channel.
 *
 * @param data The channel-pins-update payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ChannelPinsUpdate(
	data: GatewayChannelPinsUpdateDispatchData,
	client: Client
) {
	const channel = client.state.channels.peek(data.channel_id);
	if (!channel || !("lastPinTimestamp" in channel)) {
		return client.emit(
			Events.ChannelPinsUpdate,
			channel ?? null,
			data.last_pin_timestamp ?? null
		);
	}

	patchStructure(channel, {
		lastPinTimestamp: data.last_pin_timestamp ?? null
	});

	return client.emit(Events.ChannelPinsUpdate, channel, data.last_pin_timestamp ?? null);
}
