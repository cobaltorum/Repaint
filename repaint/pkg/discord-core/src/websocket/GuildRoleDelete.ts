import type Client from "../Client.js";
import type { GatewayGuildRoleDeleteDispatchData } from "@discordjs/core";

import { Events } from "../Events.js";

/**
 * Evicts a deleted guild role and emits the retained structure when one was
 * available.
 *
 * @param data The guild-role-delete payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-role-delete event.
 */
export default function GuildRoleDelete(data: GatewayGuildRoleDeleteDispatchData, client: Client) {
	const role = client.state.roles.get(data.role_id) ?? null;
	client.state.deleteRole(data.guild_id, data.role_id);

	return client.emit(Events.GuildRoleDelete, role, data.guild_id, data.role_id);
}
