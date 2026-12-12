import type Client from "../Client.js";
import type { GatewayGuildMemberRemoveDispatchData, Snowflake } from "@discordjs/core";

import { Events } from "../Events.js";

/**
 * Evicts a member that left a guild and emits the retained structure when one
 * was available.
 *
 * @param data The guild-member-remove payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-member-remove event.
 */
export default function GuildMemberRemove(
	data: GatewayGuildMemberRemoveDispatchData,
	client: Client
) {
	const key: `${Snowflake}:${Snowflake}` = `${data.guild_id}:${data.user.id}`;
	const member = client.state.members.get(key) ?? null;

	client.state.members.delete(key);
	return client.emit(Events.GuildMemberRemove, member, data.guild_id, data.user.id);
}
