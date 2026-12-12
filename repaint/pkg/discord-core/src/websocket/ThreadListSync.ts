import type { GatewayThreadListSyncDispatchData } from "@discordjs/core";

import type Client from "../Client.js";
import { Events } from "../Events.js";
import { transformThreadMember, type ThreadChannel } from "../structures/channels/index.js";

/**
 * Retains the active threads supplied by a thread-list synchronization.
 *
 * @param data The thread-list-sync payload received from Discord.
 * @param client The client that received the payload.
 */
export default function ThreadListSync(data: GatewayThreadListSyncDispatchData, client: Client) {
	const threads = new Map<string, ThreadChannel>();
	const parents = data.channel_ids === undefined ? null : new Set(data.channel_ids);
	const incoming = new Set(data.threads.map(thread => thread.id));
	for (const channel of client.state.channels.values()) {
		if (
			channel.isThread() &&
			channel.guildId === data.guild_id &&
			!channel.archived &&
			(parents === null || parents.has(channel.parentId)) &&
			!incoming.has(channel.id)
		) {
			client.state.evictChannel(channel.id);
		}
	}

	for (const thread of data.threads) {
		const transformed = client.state.channels.upsert(thread.id, {
			...thread,
			guild_id: data.guild_id
		});
		if (transformed.isThread()) threads.set(transformed.id, transformed);
	}

	const members = data.members.map(member =>
		transformThreadMember(member, client, data.guild_id)
	);
	return client.emit(Events.ThreadListSync, threads, members);
}
