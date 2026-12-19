import type Client from "../Client.js";
import type { GatewayGuildCreateDispatchData, APIUnavailableGuild } from "@discordjs/core";

import { Events } from "../Events.js";
import { isCompleteUserPayload } from "../structures/users/index.js";

/**
 * Retains an available guild's initial objects, or marks an unavailable guild
 * without manufacturing its missing structures.
 *
 * @param data The guild-create payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-create event.
 */
export default function GuildCreate(
	data: GatewayGuildCreateDispatchData | APIUnavailableGuild,
	client: Client
) {
	if (data.unavailable) {
		const guild = client.state.guilds.peek(data.id) ?? null;
		if (guild) guild.unavailable = true;
		return client.emit(Events.GuildCreate, guild, data.id, true);
	}
	if (!("roles" in data)) return;

	for (const channel of data.channels) {
		client.state.channels.upsert(channel.id, { ...channel, guild_id: data.id });
	}

	for (const thread of data.threads) {
		client.state.channels.upsert(thread.id, { ...thread, guild_id: data.id });
	}

	for (const member of data.members) {
		client.state.members.upsert(`${data.id}:${member.user.id}`, {
			...member,
			guild_id: data.id
		});
	}

	for (const presence of data.presences) {
		const user = client.state.users.patch(presence.user.id, presence.user);

		if (!user && isCompleteUserPayload(presence.user)) {
			client.state.users.upsert(presence.user.id, presence.user);
		}

		client.state.presences.upsert(`${data.id}:${presence.user.id}`, {
			...presence,
			guild_id: data.id
		});
	}

	for (const voiceState of data.voice_states) {
		if (voiceState.channel_id === null) continue;

		client.state.voiceStates.upsert(`${data.id}:${voiceState.user_id}`, {
			...voiceState,
			guild_id: data.id
		});
	}

	const guild = client.state.guilds.upsert(data.id, data);

	return client.emit(Events.GuildCreate, guild, data.id, false);
}
