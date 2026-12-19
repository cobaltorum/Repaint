import type Client from "../Client.js";
import type {
	GatewayGuildMemberUpdateDispatchData,
	GuildMemberFlags,
	Snowflake
} from "@discordjs/core";

import { Events } from "../Events.js";
import { cloneStructure } from "../structures/Utils.js";
import { transformMember } from "../structures/guilds/index.js";

/**
 * Patches a retained guild member or constructs a transient member when the
 * previous structure was not retained.
 *
 * @param data The guild-member-update payload received from Discord.
 * @param client The client that received the payload.
 * @returns The result of emitting the guild-member-update event.
 */
export default function GuildMemberUpdate(
	data: GatewayGuildMemberUpdateDispatchData,
	client: Client
) {
	const key: `${Snowflake}:${Snowflake}` = `${data.guild_id}:${data.user.id}`;
	const member = client.state.members.get(key);

	if (!member) {
		const newMember = transformMember(client, {
			...data,
			flags: data.flags ?? (0 as GuildMemberFlags)
		});

		return client.emit(Events.GuildMemberUpdate, null, newMember);
	}

	const oldMember =
		client.listenerCount(Events.GuildMemberUpdate) > 0 ? cloneStructure(member) : null;
	const newMember = client.state.members.patch(key, data);

	if (!newMember) return;

	return client.emit(Events.GuildMemberUpdate, oldMember, newMember);
}
