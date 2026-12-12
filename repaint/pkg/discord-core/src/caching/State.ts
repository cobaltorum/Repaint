import {
	ChannelType,
	type APIChannel,
	type APIGuild,
	type APIUser,
	type GatewayPresenceUpdate,
	type APIVoiceState,
	type GatewayGuildAuditLogEntryCreateDispatchData,
	type Snowflake
} from "@discordjs/core";

import {
	type Role,
	type Guild,
	type MemberPayload,
	type Member,
	transformRole,
	transformGuild,
	transformMember,
	transformMemberPatch,
	type MemberPatchPayload,
	type RolePayload
} from "../structures/guilds/index.js";

import { transformUser, transformUserPatch, type User } from "../structures/users/index.js";
import { transformChannel, type Channel, type DMChannel } from "../structures/channels/index.js";
import {
	transformMessage,
	transformMessagePatch,
	type Message,
	type MessagePatchPayload,
	type MessagePayload
} from "../structures/messages/index.js";
import { patchStructure } from "../structures/Utils.js";
import { ObjectStore, type ObjectStorePolicy, type ObjectStoreHooks } from "./ObjectStore.js";
import { transformPresence, type Presence } from "../structures/presences/index.js";
import { transformVoiceState, type VoiceState } from "../structures/voice/index.js";
import { transformAuditLogEntry, type AuditLogEntry } from "../structures/audit-logs/index.js";

import type Client from "../Client.js";

/** Retained entry keys grouped by the guild or channel that owns their lifetime. */
type ScopeIndex<Key> = Map<Snowflake, Set<Key>>;
type GuildUserKey = `${Snowflake}:${Snowflake}`;

/**
 * Owns the client's configurable stores and cross-store eviction operations.
 */
export class State {
	/** Ownership indexes contain keys only; store hooks remove empty buckets. */
	private readonly _guildRoles: ScopeIndex<Snowflake> = new Map();
	private readonly _guildMembers: ScopeIndex<GuildUserKey> = new Map();
	private readonly _guildChannels: ScopeIndex<Snowflake> = new Map();
	private readonly _guildMessages: ScopeIndex<Snowflake> = new Map();
	private readonly _guildPresences: ScopeIndex<GuildUserKey> = new Map();
	private readonly _guildVoiceStates: ScopeIndex<string> = new Map();
	private readonly _guildAuditLogEntries: ScopeIndex<Snowflake> = new Map();
	private readonly _channelMessages: ScopeIndex<Snowflake> = new Map();
	private readonly _channelVoiceStates: ScopeIndex<string> = new Map();
	/** Weak identities let live related structures share users without preventing eviction. */
	private readonly _userIdentities = new Map<Snowflake, WeakRef<User>>();
	/** Removes identity keys only after their current user has been collected. */
	private readonly _userFinalizer = new FinalizationRegistry<{
		id: Snowflake;
		reference: WeakRef<User>;
	}>(({ id, reference }) => {
		if (this._userIdentities.get(id) === reference) this._userIdentities.delete(id);
	});
	/**
	 * DM channel IDs keyed by the recipient's user ID.
	 *
	 * @internal
	 */
	private readonly _dmChannelIds = new Map<Snowflake, Snowflake>();

	/**
	 * The client instance associated with this state.
	 */
	public readonly client: Client;

	/**
	 * An object store that retains roles according to the specified retention policy.
	 */
	public readonly roles: ObjectStore<Snowflake, RolePayload, Role>;

	/**
	 * An object store that retains guilds according to the specified retention policy.
	 */
	public readonly guilds: ObjectStore<Snowflake, APIGuild, Guild>;

	/**
	 * An object store that retains members according to the specified retention policy.
	 *
	 * @remarks Key format is `${guildId}:${userId}` to uniquely identify members
	 * across different guilds. The client's member is automatically pinned when
	 * this store uses LRU retention.
	 */
	public readonly members: ObjectStore<
		`${Snowflake}:${Snowflake}`,
		MemberPayload,
		Member,
		MemberPatchPayload
	>;

	/**
	 * An object store that retains users according to the specified retention policy.
	 */
	public readonly users: ObjectStore<
		Snowflake,
		APIUser,
		User,
		Partial<APIUser> & Pick<APIUser, "id">
	>;

	/**
	 * An object store that retains channels according to the specified retention policy.
	 */
	public readonly channels: ObjectStore<Snowflake, APIChannel, Channel>;

	/**
	 * Retained one-to-one DM channel IDs keyed by recipient user ID.
	 *
	 * @remarks Use {@link getDMChannel} to resolve the channel and refresh an LRU
	 * entry. The map cannot retain channel structures after their store evicts
	 * them.
	 */
	public readonly dmChannelIds: ReadonlyMap<Snowflake, Snowflake> = this._dmChannelIds;

	/**
	 * An object store that retains messages according to the specified retention policy.
	 */
	public readonly messages: ObjectStore<Snowflake, MessagePayload, Message, MessagePatchPayload>;

	/**
	 * An object store that retains guild presences according to the specified retention policy.
	 *
	 * @remarks Key format is `${guildId}:${userId}`.
	 */
	public readonly presences: ObjectStore<
		`${Snowflake}:${Snowflake}`,
		GatewayPresenceUpdate,
		Presence
	>;

	/**
	 * An object store that retains active voice states according to the specified retention policy.
	 *
	 * @remarks Key format is `${guildId}:${userId}`.
	 */
	public readonly voiceStates: ObjectStore<string, APIVoiceState, VoiceState>;

	/**
	 * An object store that retains audit-log entries according to the specified retention policy.
	 *
	 * @remarks Entries are retained from gateway deliveries and REST audit-log fetches. Use a
	 * policy filter to retain only the entry types a client needs.
	 */
	public readonly auditLogEntries: ObjectStore<
		Snowflake,
		GatewayGuildAuditLogEntryCreateDispatchData,
		AuditLogEntry
	>;

	/**
	 * Constructs a new State instance with the specified retention policies for each object store.
	 *
	 * @param client The Client client instance.
	 * @param options The retention policies for the object stores.
	 * @returns A new State instance.
	 */
	public constructor(client: Client, options: StateOptions = {}) {
		this.client = client;
		const memberPolicy = options.members ?? {
			strategy: "LRU",
			ttl: 5 * 60 * 1000
		};
		const members =
			memberPolicy.strategy === "LRU"
				? {
						...memberPolicy,
						pin: (member: Member, key: `${Snowflake}:${Snowflake}`) =>
							member.id === client.user?.id ||
							memberPolicy.pin?.(member, key) === true
					}
				: memberPolicy;

		const roleIndex = indexHooks<Snowflake, Role>([
			{ index: this._guildRoles, scope: role => role.guildId }
		]);
		this.roles = new ObjectStore(
			data => transformRole(client, data),
			options.roles ?? { strategy: "Map" },
			undefined,
			{
				onSet: (role, key) => {
					roleIndex.onSet?.(role, key);
					const guild = this.guilds?.peek(role.guildId);
					if (!guild) return;
					const index = guild.roles.findIndex(entry => entry.id === role.id);
					if (index < 0) guild.roles.push(role);
					else guild.roles[index] = role;
				},
				onDelete: (role, key) => {
					roleIndex.onDelete?.(role, key);
					const guild = this.guilds?.peek(role.guildId);
					if (guild) guild.roles = guild.roles.filter(entry => entry.id !== role.id);
				}
			}
		);

		this.guilds = new ObjectStore(
			data => transformGuild(client, data),
			options.guilds ?? { strategy: "Map" }
		);

		this.members = new ObjectStore(
			data => transformMember(client, data),
			members,
			data => transformMemberPatch(client, data),
			indexHooks([{ index: this._guildMembers, scope: member => member.guildId }])
		);

		this.users = new ObjectStore(
			data => transformUser(client, data),
			options.users ?? { strategy: "LRU", ttl: 5 * 60 * 1000 },
			transformUserPatch,
			undefined,
			data => {
				const existing = this._userIdentities.get(data.id)?.deref();
				if (existing) return patchStructure(existing, transformUserPatch(data));
				const user = transformUser(client, data);
				const reference = new WeakRef(user);
				this._userIdentities.set(data.id, reference);
				this._userFinalizer.register(user, { id: data.id, reference });
				return user;
			}
		);

		const channelIndex = indexHooks<Snowflake, Channel>([
			{
				index: this._guildChannels,
				scope: channel => (channel.isGuildBased() ? channel.guildId : null)
			}
		]);
		this.channels = new ObjectStore(
			data => transformChannel(client, data),
			options.channels ?? { strategy: "Map" },
			undefined,
			{
				onSet: (channel, channelId) => {
					channelIndex.onSet?.(channel, channelId);
					this._indexChannel(channel, channelId);
				},
				onDelete: (channel, channelId) => {
					channelIndex.onDelete?.(channel, channelId);
					this._unindexChannel(channel, channelId);
				}
			}
		);

		this.messages = new ObjectStore(
			data => transformMessage(client, data),
			options.messages ?? { strategy: "LRU", ttl: 5 * 60 * 1000 },
			data => transformMessagePatch(client, data),
			indexHooks([
				{ index: this._guildMessages, scope: message => message.guildId },
				{ index: this._channelMessages, scope: message => message.channelId }
			])
		);

		this.presences = new ObjectStore(
			data => transformPresence(client, data),
			options.presences ?? { strategy: "None" },
			undefined,
			indexHooks([{ index: this._guildPresences, scope: presence => presence.guildId }])
		);

		this.voiceStates = new ObjectStore(
			data => transformVoiceState(client, data),
			options.voiceStates ?? { strategy: "None" },
			undefined,
			indexHooks([
				{ index: this._guildVoiceStates, scope: voiceState => voiceState.guildId },
				{ index: this._channelVoiceStates, scope: voiceState => voiceState.channelId }
			])
		);

		this.auditLogEntries = new ObjectStore(
			data => transformAuditLogEntry(data, data.guild_id),
			options.auditLogEntries ?? { strategy: "LRU", max: 100_000, ttl: 5 * 60 * 1000 },
			undefined,
			indexHooks([{ index: this._guildAuditLogEntries, scope: entry => entry.guildId }])
		);
	}

	/**
	 * Returns the retained audit-log entries for a guild without refreshing their age.
	 *
	 * @param guildId The ID of the guild whose entries should be returned.
	 * @returns The retained entries for the guild.
	 */
	public guildAuditLogEntries(guildId: Snowflake): AuditLogEntry[] {
		const entries: AuditLogEntry[] = [];

		for (const key of this._guildAuditLogEntries.get(guildId) ?? []) {
			const entry = this.auditLogEntries.peek(key);
			if (entry) entries.push(entry);
		}

		return entries;
	}

	/**
	 * Clears all entries from the object stores for roles, guilds, members, users, and channels.
	 *
	 * @remarks This method is useful for resetting the state of the client, for example, when logging out or switching accounts.
	 */
	public clear(): void {
		this._userIdentities.clear();
		this.roles.clear();
		this.guilds.clear();
		this.members.clear();
		this.users.clear();
		this.channels.clear();
		this.messages.clear();
		this.presences.clear();
		this.voiceStates.clear();
		this.auditLogEntries.clear();
		this._dmChannelIds.clear();
		for (const index of [
			this._guildRoles,
			this._guildMembers,
			this._guildChannels,
			this._guildMessages,
			this._guildPresences,
			this._guildVoiceStates,
			this._guildAuditLogEntries,
			this._channelMessages,
			this._channelVoiceStates
		])
			index.clear();
	}

	/**
	 * Normalizes a role and synchronizes a retained guild even when role retention is disabled.
	 * @param data The role payload with its owning guild ID.
	 * @returns The normalized role shared by retained views.
	 */
	public upsertRole(data: RolePayload): Role {
		const role = this.roles.upsert(data.id, data);
		if (!this.roles.enabled) {
			const guild = this.guilds.peek(data.guild_id);
			if (guild) {
				const index = guild.roles.findIndex(entry => entry.id === data.id);
				if (index < 0) guild.roles.push(role);
				else guild.roles[index] = role;
			}
		}
		return role;
	}

	/**
	 * Returns retained channels for one guild without refreshing their cache age.
	 *
	 * @param guildId The guild whose channels should be read.
	 * @returns The retained guild channels, including retained threads.
	 */
	public getGuildChannels(guildId: Snowflake): Channel[] {
		const channels: Channel[] = [];

		for (const id of this._guildChannels.get(guildId) ?? []) {
			const channel = this.channels.peek(id);
			if (channel) channels.push(channel);
		}

		return channels;
	}

	/**
	 * Returns retained roles for one guild without refreshing their cache age.
	 *
	 * @param guildId The guild whose roles should be read.
	 * @returns The retained guild roles.
	 */
	public getGuildRoles(guildId: Snowflake): Role[] {
		const roles: Role[] = [];

		for (const id of this._guildRoles.get(guildId) ?? []) {
			const role = this.roles.peek(id);
			if (role) roles.push(role);
		}

		return roles;
	}

	/**
	 * Removes a role from both the role store and its retained guild view.
	 * @param guildId The guild whose role collection should be updated.
	 * @param roleId The role to remove.
	 */
	public deleteRole(guildId: Snowflake, roleId: Snowflake): void {
		this.roles.delete(roleId);
		const guild = this.guilds.peek(guildId);
		if (guild) guild.roles = guild.roles.filter(role => role.id !== roleId);
	}

	/**
	 * Removes roles absent from a complete guild snapshot without scanning other guilds.
	 * @param guildId The guild whose role list was refreshed.
	 * @param retainedIds The role IDs present in the complete payload.
	 */
	public reconcileGuildRoles(guildId: Snowflake, retainedIds: ReadonlySet<Snowflake>): void {
		for (const roleId of this._guildRoles.get(guildId) ?? []) {
			if (!retainedIds.has(roleId)) this.deleteRole(guildId, roleId);
		}
	}

	/**
	 * Resolves a retained one-to-one DM channel by recipient user ID.
	 *
	 * @param userId The recipient's user ID.
	 * @returns The retained DM channel, or `undefined` when no channel is retained.
	 */
	public getDMChannel(userId: Snowflake): DMChannel | undefined {
		const channelId = this._dmChannelIds.get(userId);
		if (!channelId) return undefined;

		const channel = this.channels.get(channelId);

		if (
			channel?.isDMBased() &&
			channel.type === ChannelType.DM &&
			channel.recipientId === userId
		) {
			return channel;
		}

		this._dmChannelIds.delete(userId);
		return undefined;
	}

	/**
	 * Evicts all entries related to a specific guild from the object stores for roles, guilds, members, and channels.
	 *
	 * @param guildId The ID of the guild to evict.
	 * @remarks This method is useful for cleaning up state when a guild is deleted or the client leaves a guild.
	 */
	public evictGuild(guildId: Snowflake): void {
		this.guilds.delete(guildId);
		deleteScoped(this._guildRoles, guildId, key => this.roles.delete(key));
		deleteScoped(this._guildMembers, guildId, key => this.members.delete(key));
		deleteScoped(this._guildChannels, guildId, key => this.evictChannel(key));
		deleteScoped(this._guildMessages, guildId, key => this.messages.delete(key));
		deleteScoped(this._guildPresences, guildId, key => this.presences.delete(key));
		deleteScoped(this._guildVoiceStates, guildId, key => this.voiceStates.delete(key));
		deleteScoped(this._guildAuditLogEntries, guildId, key =>
			this.auditLogEntries.delete(key)
		);
	}

	/**
	 * Evicts a channel and state whose lifetime is scoped to that channel.
	 *
	 * @param channelId The ID of the channel to evict.
	 */
	public evictChannel(channelId: Snowflake): void {
		this.channels.delete(channelId);
		deleteScoped(this._channelMessages, channelId, key => this.messages.delete(key));
		deleteScoped(this._channelVoiceStates, channelId, key => this.voiceStates.delete(key));
	}

	/**
	 * Adds a retained one-to-one DM channel to the recipient index.
	 *
	 * @param channel The retained channel.
	 * @param channelId The retained channel's ID.
	 *
	 * @internal
	 */
	private _indexChannel(channel: Channel, channelId: Snowflake): void {
		if (channel.isDMBased() && channel.type === ChannelType.DM && channel.recipientId) {
			this._dmChannelIds.set(channel.recipientId, channelId);
		}
	}

	/**
	 * Removes a retained one-to-one DM channel from the recipient index.
	 *
	 * @param channel The channel leaving the store.
	 * @param channelId The channel's retained ID.
	 *
	 * @internal
	 */
	private _unindexChannel(channel: Channel, channelId: Snowflake): void {
		if (
			channel.isDMBased() &&
			channel.type === ChannelType.DM &&
			channel.recipientId &&
			this._dmChannelIds.get(channel.recipientId) === channelId
		) {
			this._dmChannelIds.delete(channel.recipientId);
		}
	}
}

/** Maintains ownership buckets for store-managed writes, replacements, and removals. */
function indexHooks<Key, Value>(
	bindings: readonly {
		index: ScopeIndex<Key>;
		scope: (value: Value) => Snowflake | null | undefined;
	}[]
): ObjectStoreHooks<Key, Value> {
	// Save ownership at insertion so resubmitting a mutated object can remove its old buckets.
	const owners = new Map<Key, readonly (Snowflake | null | undefined)[]>();
	/** Removes the last recorded ownership, even if a stale entry was hidden by peek(). */
	function remove(key: Key): void {
		const ids = owners.get(key);
		owners.delete(key);
		if (!ids) return;
		for (let position = 0; position < bindings.length; position++) {
			const { index } = bindings[position]!;
			const id = ids[position];
			if (id === null || id === undefined) continue;
			const keys = index.get(id);
			keys?.delete(key);
			if (keys?.size === 0) index.delete(id);
		}
	}
	return {
		onSet(value, key) {
			remove(key);
			const ids = bindings.map(binding => binding.scope(value));
			owners.set(key, ids);
			for (let position = 0; position < bindings.length; position++) {
				const { index } = bindings[position]!;
				const id = ids[position];
				if (id === null || id === undefined) continue;
				let keys = index.get(id);
				if (!keys) index.set(id, (keys = new Set()));
				keys.add(key);
			}
		},
		onDelete(_value, key) {
			remove(key);
		}
	};
}

/** Deletes only the retained keys owned by one scope; removal hooks maintain the indexes. */
function deleteScoped<Key>(
	index: ScopeIndex<Key>,
	id: Snowflake,
	remove: (key: Key) => void
): void {
	for (const key of index.get(id) ?? []) remove(key);
	index.delete(id);
}

export interface StateOptions {
	/**
	 * The retention policy for the roles object store.
	 */
	roles?: ObjectStorePolicy<Snowflake, Role>;

	/**
	 * The retention policy for the guilds object store.
	 */
	guilds?: ObjectStorePolicy<Snowflake, Guild>;

	/**
	 * The retention policy for the members object store.
	 *
	 * @remarks The client's member is automatically pinned when this policy uses
	 * LRU retention. A custom pin predicate can retain additional members.
	 */
	members?: ObjectStorePolicy<`${Snowflake}:${Snowflake}`, Member>;

	/**
	 * The retention policy for the users object store.
	 */
	users?: ObjectStorePolicy<Snowflake, User>;

	/**
	 * The retention policy for the channels object store.
	 */
	channels?: ObjectStorePolicy<Snowflake, Channel>;

	/**
	 * The retention policy for the messages object store.
	 */
	messages?: ObjectStorePolicy<Snowflake, Message>;

	/**
	 * The retention policy for the presence object store.
	 */
	presences?: ObjectStorePolicy<`${Snowflake}:${Snowflake}`, Presence>;

	/**
	 * The retention policy for the voice-state object store.
	 */
	voiceStates?: ObjectStorePolicy<string, VoiceState>;

	/**
	 * The retention policy for the audit-log entry object store.
	 */
	auditLogEntries?: ObjectStorePolicy<Snowflake, AuditLogEntry>;
}
