import {
	userFromJSON,
	guildFromJSON,
	roleFromJSON,
	memberFromJSON,
	channelFromJSON,
	messageFromJSON,
	presenceFromJSON,
	voiceStateFromJSON,
	type UserJSON,
	type GuildJSON,
	type RoleJSON,
	type MemberJSON,
	type ChannelJSON,
	type MessageJSON,
	type PresenceJSON,
	type VoiceStateJSON
} from "../structures/index.js";
import type { GatewayCheckpoint, ShardScope } from "./Types.js";
import type Client from "../Client.js";

/**
 * Native serialized cache contents, independent of an application's process layout.
 */
export interface GatewayState {
	/**
	 * The authenticated bot user.
	 */
	user: UserJSON;

	/**
	 * The authenticated Discord application ID.
	 */
	applicationId: string;

	/**
	 * Retained users referenced by this shard.
	 */
	users: UserJSON[];

	/**
	 * Retained guilds, including their embedded role, emoji, and sticker metadata.
	 */
	guilds: GuildJSON[];

	/**
	 * Retained roles with guild ownership.
	 */
	roles: RoleJSON[];

	/**
	 * Retained guild members.
	 */
	members: MemberJSON[];

	/**
	 * Retained channels and threads.
	 */
	channels: ChannelJSON[];

	/**
	 * Messages retained under the relay's configured cache policy.
	 */
	messages: MessageJSON[];

	/**
	 * Presences retained under the relay's configured cache policy.
	 */
	presences: PresenceJSON[];

	/**
	 * Active voice states retained by the relay.
	 */
	voiceStates: VoiceStateJSON[];
}

/**
 * Captures retained state synchronously at a dispatch boundary.
 *
 * @param client A relay mirror or worker that has received READY.
 * @param scope The shard to capture. Omitted, every retained entity is captured, as a relay
 * mirror holds exactly one shard.
 * @returns Native serialized structures with no Discord session credentials.
 */
export function captureGatewayState(client: Client, scope?: ShardScope): GatewayState {
	if (!client.user || !client.applicationId)
		throw new Error("The shard has not received READY.");

	if (!scope) {
		return {
			user: client.user.toJSON(),
			applicationId: client.applicationId,
			users: [...client.state.users.values()].map(value => value.toJSON()),
			guilds: [...client.state.guilds.values()].map(value => value.toJSON()),
			roles: [...client.state.roles.values()].map(value => value.toJSON()),
			members: [...client.state.members.values()].map(value => value.toJSON()),
			channels: [...client.state.channels.values()].map(value => value.toJSON()),
			messages: [...client.state.messages.values()].map(value => value.toJSON()),
			presences: [...client.state.presences.values()].map(value => value.toJSON()),
			voiceStates: [...client.state.voiceStates.values()].map(value => value.toJSON())
		};
	}

	// Direct messages belong to shard 0, matching Discord's routing.
	const ownsDirectMessages = scope.shardId === 0;
	const isOwned = (guildId: string | null | undefined): boolean =>
		guildId ? isShardGuild(guildId, scope) : ownsDirectMessages;

	const members = [...client.state.members.values()].filter(value => isOwned(value.guildId));
	const presences = [...client.state.presences.values()].filter(value => isOwned(value.guildId));
	const voiceStates = [...client.state.voiceStates.values()].filter(value =>
		isOwned(value.guildId)
	);
	const channels = [...client.state.channels.values()].filter(value =>
		isOwned(value.isGuildBased() ? value.guildId : null)
	);

	// Users have no guild, so keep the ones this shard's entities refer to.
	const userIds = new Set<string>([client.user.id]);
	for (const member of members) userIds.add(member.id);
	for (const presence of presences) userIds.add(presence.userId);
	for (const voiceState of voiceStates) userIds.add(voiceState.userId);
	for (const channel of channels) {
		if (channel.isDMBased() && "recipientId" in channel && channel.recipientId) {
			userIds.add(channel.recipientId);
		}
	}

	const users = [...userIds].flatMap(id => client.state.users.peek(id) ?? []);

	return {
		user: client.user.toJSON(),
		applicationId: client.applicationId,
		users: users.map(value => value.toJSON()),
		guilds: [...client.state.guilds.values()]
			.filter(value => isOwned(value.id))
			.map(value => value.toJSON()),
		roles: [...client.state.roles.values()]
			.filter(value => isOwned(value.guildId))
			.map(value => value.toJSON()),
		members: members.map(value => value.toJSON()),
		channels: channels.map(value => value.toJSON()),
		messages: [...client.state.messages.values()]
			.filter(value => isOwned(value.guildId))
			.map(value => value.toJSON()),
		presences: presences.map(value => value.toJSON()),
		voiceStates: voiceStates.map(value => value.toJSON())
	};
}

/**
 * Discards every retained entity that belongs to one shard.
 *
 * @param client The Client client holding the state.
 * @param scope The shard whose state is discarded.
 */
export function evictShardState(client: Client, scope: ShardScope): void {
	for (const guild of client.state.guilds.values()) {
		if (isShardGuild(guild.id, scope)) client.state.evictGuild(guild.id);
	}

	if (scope.shardId === 0) {
		client.state.channels.deleteWhere(channel => !channel.isGuildBased());
		client.state.messages.deleteWhere(message => !message.guildId);
	}
}

/**
 * Checks whether Discord routes a guild to a shard.
 *
 * @param guildId The guild.
 * @param scope The shard and the application's shard count.
 */
function isShardGuild(guildId: string, scope: ShardScope): boolean {
	return Number((BigInt(guildId) >> 22n) % BigInt(scope.shardCount)) === scope.shardId;
}

/**
 * Restores one shard through native deserializers and normal store indexing hooks.
 *
 * @param client The Client client receiving the checkpoint.
 * @param checkpoint The consistent shard state and delivery boundary.
 */
export function restoreGatewayState(client: Client, checkpoint: GatewayCheckpoint): void {
	const data = checkpoint.state;
	if (client.applicationId && client.applicationId !== data.applicationId) {
		throw new Error("The gateway checkpoint belongs to another Discord application.");
	}

	evictShardState(client, checkpoint);

	for (const value of data.users) client.state.users.set(value.id, userFromJSON(client, value));
	const user = userFromJSON(client, data.user);
	client.state.users.set(user.id, user);
	Object.defineProperty(client, "user", { value: user, configurable: true });
	Object.defineProperty(client, "applicationId", {
		value: data.applicationId,
		configurable: true
	});

	for (const value of data.guilds)
		client.state.guilds.set(value.id, guildFromJSON(client, value));
	for (const value of data.roles) client.state.roles.set(value.id, roleFromJSON(client, value));
	for (const value of data.channels)
		client.state.channels.set(value.id, channelFromJSON(client, value));
	for (const value of data.members)
		client.state.members.set(`${value.guildId}:${value.id}`, memberFromJSON(client, value));
	for (const value of data.messages)
		client.state.messages.set(value.id, messageFromJSON(client, value));
	for (const value of data.presences)
		client.state.presences.set(
			`${value.guildId}:${value.userId}`,
			presenceFromJSON(client, value)
		);
	for (const value of data.voiceStates)
		client.state.voiceStates.set(
			`${value.guildId}:${value.userId}`,
			voiceStateFromJSON(client, value)
		);
}
