import type Client from "../Client.js";
import type { GatewayGuildUpdateDispatchData } from "@discordjs/core";

import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Updates a retained guild and emits snapshots from before and after the
 * update.
 *
 * @param data The guild-update payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-update event.
 */
export default function GuildUpdate(data: GatewayGuildUpdateDispatchData, client: Client) {
	const retainedGuild = client.state.guilds.peek(data.id);
	const oldGuild =
		retainedGuild && client.listenerCount(Events.GuildUpdate) > 0
			? cloneStructure(retainedGuild)
			: null;

	const newGuild = client.state.guilds.upsert(data.id, data);
	return client.emit(Events.GuildUpdate, oldGuild, newGuild);
}
