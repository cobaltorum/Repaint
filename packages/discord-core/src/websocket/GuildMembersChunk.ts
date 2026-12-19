import type { GatewayGuildMembersChunkDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import type { Member } from "../structures/guilds/index.js";
import type { Presence } from "../structures/presences/index.js";

/**
 * Retains members and presences supplied by a guild-members chunk.
 *
 * @param data The guild-members-chunk payload received from Discord.
 * @param client The client that received the payload.
 */
export default function GuildMembersChunk(
	data: GatewayGuildMembersChunkDispatchData,
	client: Client
) {
	const members: Member[] = [];
	const presences: Presence[] = [];

	for (const member of data.members) {
		members.push(
			client.state.members.upsert(`${data.guild_id}:${member.user.id}`, {
				...member,
				guild_id: data.guild_id
			})
		);
	}

	for (const presence of data.presences ?? []) {
		presences.push(
			client.state.presences.upsert(`${data.guild_id}:${presence.user.id}`, {
				...presence,
				guild_id: data.guild_id
			})
		);
	}

	return client.emit(Events.GuildMembersChunk, members, presences);
}
