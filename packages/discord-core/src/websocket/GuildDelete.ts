import type Client from "../Client.js";
import type { GatewayGuildDeleteDispatchData } from "@discordjs/core";

import { Events } from "../Events.js";

/**
 * Evicts the state associated with a deleted or unavailable guild and emits
 * the retained guild when it was available.
 *
 * @param data The guild-delete payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-delete event.
 */
export default function GuildDelete(data: GatewayGuildDeleteDispatchData, client: Client) {
	const guild = client.state.guilds.get(data.id) ?? null;
	const unavailable = data.unavailable === true;
	if (unavailable) {
		if (guild) guild.unavailable = true;
	} else client.state.evictGuild(data.id);

	return client.emit(Events.GuildDelete, guild, data.id, unavailable);
}
