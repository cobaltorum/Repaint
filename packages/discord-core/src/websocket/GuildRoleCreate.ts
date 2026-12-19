import type Client from "../Client.js";
import type { GatewayGuildRoleCreateDispatchData } from "@discordjs/core";

import { Events } from "../Events.js";

/**
 * Retains a newly created guild role and emits its normalized structure.
 *
 * @param data The guild-role-create payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-role-create event.
 */
export default function GuildRoleCreate(data: GatewayGuildRoleCreateDispatchData, client: Client) {
	const role = client.state.upsertRole({
		...data.role,
		guild_id: data.guild_id
	});

	return client.emit(Events.GuildRoleCreate, role);
}
