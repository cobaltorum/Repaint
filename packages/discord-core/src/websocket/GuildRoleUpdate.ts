import type Client from "../Client.js";
import type { GatewayGuildRoleUpdateDispatchData } from "@discordjs/core";

import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";

/**
 * Updates a retained guild role and emits snapshots from before and after the
 * update.
 *
 * @param data The guild-role-update payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-role-update event.
 */
export default function GuildRoleUpdate(data: GatewayGuildRoleUpdateDispatchData, client: Client) {
	const retainedRole = client.state.roles.peek(data.role.id);
	const oldRole =
		retainedRole && client.listenerCount(Events.GuildRoleUpdate) > 0
			? cloneStructure(retainedRole)
			: null;

	const newRole = client.state.upsertRole({
		...data.role,
		guild_id: data.guild_id
	});

	return client.emit(Events.GuildRoleUpdate, oldRole, newRole);
}
