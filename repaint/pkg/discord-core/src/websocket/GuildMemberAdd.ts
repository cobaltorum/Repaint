import type Client from "../Client.js";
import type { GatewayGuildMemberAddDispatchData } from "@discordjs/core";

import { Events } from "../Events.js";

/**
 * Retains a member that joined a guild and emits its normalized structure.
 *
 * @param data The guild-member-add payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-member-add event.
 */
export default function GuildMemberAdd(data: GatewayGuildMemberAddDispatchData, client: Client) {
	const member = client.state.members.upsert(`${data.guild_id}:${data.user.id}`, data);

	return client.emit(Events.GuildMemberAdd, member);
}
