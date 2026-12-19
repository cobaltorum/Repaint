import {
	API,
	ChannelType,
	GatewayIntentBits,
	type CreateMessageOptions,
	type CreateAutocompleteResponseOptions,
	type CreateInteractionDeferResponseOptions,
	type CreateInteractionFollowUpResponseOptions,
	type CreateInteractionResponseOptions,
	type CreateInteractionUpdateMessageResponseOptions,
	type CreateModalResponseOptions,
	type CreateStickerOptions,
	type CreateWebhookMessageOptions,
	type EditMessageOptions,
	type EditInteractionResponseOptions,
	type EditWebhookMessageOptions,
	type RESTPatchCurrentApplicationJSONBody,
	type StartForumThreadOptions,
	type GatewayDispatchPayload,type APIChannel,type APIApplicationCommand,type APIGuildMember,type APIRole,type APIVoiceState,type RESTGetAPIApplicationCommandsQuery,type RESTGetAPIApplicationGuildCommandsQuery,type RESTPatchAPIApplicationEmojiJSONBody,type RESTPatchAPIApplicationCommandJSONBody,type RESTPatchAPIApplicationGuildCommandJSONBody,type RESTPatchAPIChannelJSONBody,type RESTPatchAPIWebhookJSONBody,type RESTPostAPIApplicationEmojiJSONBody,type RESTPostAPIApplicationCommandsJSONBody,type RESTPostAPIApplicationGuildCommandsJSONBody,type RESTPostAPIChannelInviteJSONBody,type RESTPostAPIChannelThreadsJSONBody,type RESTPostAPIChannelWebhookJSONBody,type RESTPostAPISoundboardSendSoundJSONBody,type RESTPostAPIWebhookWithTokenGitHubQuery,type RESTPostAPIWebhookWithTokenSlackQuery,type RESTGetAPIWebhookWithTokenMessageQuery,type RESTPostAPIStageInstanceJSONBody,type RESTPutAPIApplicationCommandPermissionsJSONBody,type RESTPutAPIApplicationCommandsJSONBody,type RESTPutAPIApplicationGuildCommandsJSONBody,type RESTGetAPIChannelMessageReactionUsersQuery,type RESTGetAPIChannelMessagesQuery,type RESTGetAPIChannelThreadsArchivedQuery,type RESTGetAPIChannelUsersThreadsArchivedResult,type RESTGetAPIInviteQuery,type RESTGetAPICurrentUserGuildsQuery,type RESTGetAPIEntitlementsQuery,type RESTGetAPIPollAnswerVotersQuery,type RESTGetAPISKUSubscriptionsQuery,type RESTGetAPIGuildMembersQuery,type RESTGetAPIGuildMembersSearchQuery,type RESTGetAPIGuildMessagesSearchQuery,type RESTGetAPIGuildBansQuery,type RESTGetAPIGuildPruneCountQuery,type RESTGetAPIGuildScheduledEventQuery,type RESTGetAPIGuildScheduledEventsQuery,type RESTGetAPIGuildScheduledEventUsersQuery,type RESTGetAPIGuildQuery,type RESTPatchAPIGuildJSONBody,type RESTPatchAPIGuildMemberJSONBody,type RESTPatchAPIGuildChannelPositionsJSONBody,type RESTPatchAPIGuildRoleJSONBody,type RESTPatchAPIGuildRolePositionsJSONBody,type RESTPatchAPIGuildWelcomeScreenJSONBody,type RESTPatchAPIGuildEmojiJSONBody,type RESTPatchAPIGuildScheduledEventJSONBody,type RESTPatchAPIGuildStickerJSONBody,type RESTPatchAPIGuildSoundboardSoundJSONBody,type RESTPatchAPIGuildTemplateJSONBody,type RESTPatchAPIAutoModerationRuleJSONBody,type RESTPatchAPIStageInstanceJSONBody,type RESTPatchAPIGuildWidgetSettingsJSONBody,type RESTPatchAPICurrentGuildMemberJSONBody,type RESTPatchAPICurrentUserJSONBody,type RESTPatchAPIGuildVoiceStateCurrentMemberJSONBody,type RESTPatchAPIGuildVoiceStateUserJSONBody,type RESTPostAPIGuildsJSONBody,type RESTPostAPIGuildChannelJSONBody,type RESTPostAPIGuildBulkBanJSONBody,type RESTPostAPIGuildRoleJSONBody,type RESTPostAPIGuildPruneJSONBody,type RESTPostAPIGuildEmojiJSONBody,type RESTPostAPIGuildScheduledEventJSONBody,type RESTPostAPIGuildTemplatesJSONBody,type RESTPostAPIGuildSoundboardSoundJSONBody,type RESTPostAPIAutoModerationRuleJSONBody,type RESTPostAPIEntitlementJSONBody,type RESTPostAPIInteractionCallbackQuery,type RESTOAuth2AuthorizationQuery,type RESTPostOAuth2AccessTokenURLEncodedData,type RESTPostOAuth2ClientCredentialsURLEncodedData,type RESTPostOAuth2RefreshTokenURLEncodedData,type RESTPostOAuth2TokenRevocationQuery,type RESTGetAPIAuditLogQuery,type RESTPutAPIGuildMemberJSONBody,type RESTPutAPIGuildIncidentActionsJSONBody,type RESTPutAPIGuildOnboardingJSONBody,type RESTPutAPICurrentUserApplicationRoleConnectionJSONBody,type RESTPutAPIApplicationRoleConnectionMetadataJSONBody,type RESTPutAPIGuildBanJSONBody,type GuildMFALevel,type GuildWidgetStyle,type RESTPutAPIChannelPermissionJSONBody,type RESTPutAPIChannelRecipientJSONBody,type Snowflake
} from "@discordjs/core";



import { WebSocketManager } from "./gateway/WebSocketManager.js";
import {
	GatewayEvents,
	type Gateway,
	type GatewayContext,
	type GatewayDispatch,
	type GatewayHeartbeat,
	type GatewayLifecycle,
	type ShardAssignment
} from "./gateway/Types.js";
import { captureGatewayState, evictShardState, restoreGatewayState } from "./gateway/State.js";
import { resolveIntents, resolveShardIds, validateShardAssignment } from "./gateway/Options.js";
import { AsyncEventEmitter } from "./AsyncEventEmitter.js";
import { Events, type ClientEvents } from "./Events.js";
import type {
	ClientChannelPermissionsQuery,
	ClientRESTAuditLogOptions,
	ClientRESTFetchOptions,
	ClientRESTRequestOptions,
	ClientWebhookAuditLogOptions,
	ClientWebhookMessageDeleteQuery,
	ClientWebhookRequestOptions
} from "./RESTOptions.js";
import { State, type StateOptions } from "./caching/State.js";
import {
	MessageDeleteResolver,
	type ResolveMessageDeleterOptions
} from "./caching/MessageDeleteResolver.js";
import { REST, RESTEvents } from "@discordjs/rest";
import type { WebSocketManagerOptions } from "@discordjs/ws";
import {
	connectToShardingManager,
	getShardData,
	type ShardConnection
} from "./sharding/ShardConnection.js";
import { WebsocketEventHandlers } from "./websocket/index.js";
import { PermissionsBitField } from "./structures/bitfields/index.js";
import { patchStructure } from "./structures/Utils.js";

import {
	transformApplication,
	transformActivityInstance,
	transformApplicationCommand,
	transformApplicationRoleConnection,
	transformApplicationRoleConnectionMetadata,
	transformAuditLog,
	transformAutoModerationRule,
	transformBan,
	transformChannel,
	transformEmoji,
	transformEntitlement,
	transformFollowedChannel,
	transformGatewayInfo,
	transformGuildApplicationCommandPermissions,
	transformGuildIncidentsData,
	transformGuildOnboarding,
	transformGuildPreview,
	transformGuildScheduledEvent,
	transformGuildScheduledEventUser,
	transformGuildTemplate,
	transformGuildVanityURL,
	transformGuildWidget,
	transformGuildWidgetSettings,
	transformIntegration,
	transformInteractionCallbackResponse,
	transformInvite,
	transformOAuth2Authorization,
	transformOAuth2Token,
	transformPartialEntitlement,
	transformPartialGuild,
	transformPermissionOverwrite,
	transformSKU,
	transformSoundboardSound,
	transformStageInstance,
	transformSticker,
	transformStickerPack,
	transformSubscription,
	transformThreadMember,
	transformUserConnection,
	transformVoiceRegion,
	transformWebhook,
	transformWelcomeScreen,
	type Application,
	type ActivityInstance,
	type ApplicationCommand,
	type ApplicationRoleConnection,
	type ApplicationRoleConnectionMetadata,
	type AuditLog,
	type AutoModerationRule,
	type Ban,
	type BaseInteraction,
	type Channel,
	type DMChannel,
	type Emoji,
	type Entitlement,
	type FollowedChannel,
	type GatewayInfo,
	type Guild,
	type GuildApplicationCommandPermissions,
	type GuildIncidentsData,
	type GuildOnboarding,
	type GuildPreview,
	type GuildScheduledEvent,
	type GuildScheduledEventUser,
	type GuildTemplate,
	type GuildVanityURL,
	type GuildWidget,
	type GuildWidgetSettings,
	type Integration,
	type InteractionCallbackResponse,
	type Invite,
	type Member,
	type Message,
	type OAuth2Authorization,
	type OAuth2Token,
	type PartialEntitlement,
	type PartialGuild,
	type PermissionOverwrite,
	type Role,
	type SKU,
	type SoundboardSound,
	type StageInstance,
	type Sticker,
	type StickerPack,
	type Subscription,
	type ThreadChannel,
	type ThreadMember,
	type User,
	type UserConnection,
	type VoiceRegion,
	type VoiceState,
	type Webhook,
	type WelcomeScreen
} from "./structures/index.js";

/**
 * Discord's computed permission response.
 */
interface APIPermissionsResponse {
	/**
	 * The computed permissions as a decimal bit field.
	 */
	permissions: string;
}

/**
 * A lightweight Discord client with typed gateway events, REST methods, and
 * configurable object retention.
 */
export default class Client extends AsyncEventEmitter<ClientEvents> {
	/**
	 * The client's application ID.
	 *
	 * @remarks This is an empty string until Discord sends the Ready payload.
	 */
	public readonly applicationId: Snowflake = "";

	/**
	 * The user the client logged in as.
	 *
	 * @remarks This property becomes available after Discord sends the Ready
	 * payload.
	 */
	public readonly user!: User;

	/**
	 * The state manager that retains objects according to the specified retention policies.
	 */
	public readonly state: State;

	/**
	 * Works out who deleted messages from audit-log entries.
	 *
	 * @internal
	 */
	private readonly _messageDeleteResolver: MessageDeleteResolver;

	/**
	 * The REST manager used by the client.
	 */
	public readonly rest: REST;

	/**
	 * The typed low-level Discord REST facade used by client methods.
	 *
	 * @internal
	 */
	protected readonly api: API;

	/**
	 * The configured gateway transport used by the client.
	 */
	public readonly gateway: Gateway;

	/**
	 * Alias for the configured gateway. Prefer gateway for transport-independent code.
	 */
	public readonly ws: Gateway;

	/**
	 * The connection to the parent sharding manager, when one spawned this
	 * process.
	 */
	public readonly shard: ShardConnection<this> | null;

	/**
	 * The current status of the client.
	 *
	 * @internal
	 */
	private _status: ClientStatus = ClientStatus.Idle;

	/**
	 * The timestamp when every assigned gateway shard most recently became ready.
	 *
	 * @internal
	 */
	private _readyTimestamp: number | null = null;

	/**
	 * The gateway shard IDs that have completed their current READY handshake.
	 *
	 * @internal
	 */
	private readonly _readyShardIds = new Set<number>();

	/**
	 * The gateway shard IDs assigned to this client process.
	 *
	 * @internal
	 */
	private _expectedShardIds = new Set<number>();

	/**
	 * The shard count associated with the currently retained gateway state.
	 *
	 * @internal
	 */
	private _gatewayShardCount: number | null = null;

	/**
	 * Whether the current dispatch is historical cache synchronization.
	 *
	 * @internal
	 */
	private _isReplaying = false;

	/**
	 * Gateway settings inherited from the client or its process manager.
	 *
	 * @internal
	 */
	private readonly _gatewayOptions: Pick<GatewayContext, "intents" | "shardIds" | "shardCount">;

	/**
	 * The latest heartbeat latencies for all gateway shards, keyed by shard ID.
	 *
	 * @internal
	 */
	private _pings = new Map<number, number>();

	/**
	 * The total of all heartbeat latencies for all gateway shards.
	 *
	 * @internal
	 */
	private _pingsTotal = 0;

	/**
	 * Constructs a Client client.
	 *
	 * @param options The client configuration.
	 */
	public constructor(options: ClientOptions) {
		super();

		// Relay mirrors share the relay's process, so they must not claim its shard IPC channel.
		const isMirror = options.mirror ?? false;
		const shardData = isMirror ? null : getShardData();
		const shardIds = options.shardIds ?? shardData?.shardIds;
		const shardCount = options.shardCount ?? shardData?.shardCount;
		const rest = isMirror
			? new REST({ version: "10", handlerSweepInterval: 0, hashSweepInterval: 0 })
			: new REST({ version: "10" });
		const gateway = options.gateway ?? new WebSocketManager();

		this.rest = rest;
		this.api = new API(rest);
		this.gateway = gateway;
		this.ws = gateway;
		this._gatewayOptions = {
			intents: resolveIntents(options.intents),
			shardIds: resolveShardIds(shardIds),
			shardCount: shardCount ?? undefined
		};
		this.shard = isMirror ? null : connectToShardingManager(this);
		this.state = new State(this, options.state);
		this._messageDeleteResolver = new MessageDeleteResolver(this);

		this.rest.on(RESTEvents.Debug, message => this.emit(Events.Debug, message));
	}

	/**
	 * Configures the Discord token and opens the gateway connection.
	 *
	 * @param token The Discord bot token.
	 * @returns A promise that resolves after the gateway connects.
	 */
	public async login(token: string): Promise<void> {
		this._status = ClientStatus.Connecting;
		this._readyShardIds.clear();
		this.rest.setToken(token);

		try {
			await this.gateway.connect({
				...this._gatewayOptions,
				rest: this.rest,
				token,
				configure: assignment => this._configureGateway(assignment),
				dispatch: data => this._dispatchGatewayPacket(data),
				restore: checkpoint => restoreGatewayState(this, checkpoint),
				capture: scope => captureGatewayState(this, scope),
				evict: scope => evictShardState(this, scope),
				event: event => this._handleGatewayEvent(event),
				heartbeat: data => this._recordHeartbeat(data),
				debug: message => {
					this.emit(Events.Debug, message);
				}
			});
		} catch (error) {
			// The connection failure is the error worth reporting; cleanup is best effort.
			await this.gateway.destroy().catch(() => undefined);
			this._status = ClientStatus.Idle;
			this._expectedShardIds.clear();
			throw error;
		}
	}

	/**
	 * Closes the gateway, shard IPC, and REST sweepers.
	 *
	 * @returns A promise that resolves after the gateway closes.
	 */
	public async destroy(): Promise<void> {
		this.shard?.dispose();
		this.rest.clearHandlerSweeper();
		this.rest.clearHashSweeper();

		// The gateway closes first, while the state it may save on shutdown is still intact.
		try {
			await this.gateway.destroy();
		} finally {
			this._clearSession();
		}
	}

	/**
	 * Forgets every shard, cached entity, and the authenticated identity after shutdown.
	 */
	private _clearSession(): void {
		this._status = ClientStatus.Idle;
		this._readyTimestamp = null;
		this._readyShardIds.clear();
		this._expectedShardIds.clear();
		this._pings.clear();
		this._pingsTotal = 0;
		this.state.clear();
		this._gatewayShardCount = null;
		Reflect.deleteProperty(this, "user");
		Reflect.deleteProperty(this, "applicationId");
	}

	/**
	 * The average heartbeat latency for all gateway shards, in milliseconds.
	 */
	public get ping(): number {
		return this._pings.size === 0 ? 0 : this._pingsTotal / this._pings.size;
	}

	/**
	 * The current gateway lifecycle status of the client.
	 */
	public get status(): ClientStatus {
		return this._status;
	}

	/**
	 * The timestamp when the client most recently became ready.
	 *
	 * @remarks This is `null` before Ready and after the client is destroyed.
	 */
	public get readyTimestamp(): number | null {
		return this._readyTimestamp;
	}

	/**
	 * The date when the client most recently became ready.
	 *
	 * @remarks This is `null` before Ready and after the client is destroyed.
	 */
	public get readyAt(): Date | null {
		return this._readyTimestamp === null ? null : new Date(this._readyTimestamp);
	}

	/**
	 * The number of milliseconds for which the client has been ready.
	 *
	 * @remarks This is `null` before Ready and after the client is destroyed.
	 */
	public get uptime(): number | null {
		return this._readyTimestamp === null ? null : Date.now() - this._readyTimestamp;
	}

	/**
	 * Determines whether the client has received a Ready payload.
	 *
	 * @returns Whether the client is ready to process gateway events.
	 */
	public isReady(): boolean {
		return this._status === ClientStatus.Ready;
	}

	/**
	 * Resolves a retained member's guild-wide permissions.
	 *
	 * @param guildId The guild containing the member.
	 * @param userId The member's user ID.
	 * @returns The member's permissions, or `null` when the member is not retained.
	 */
	public getMemberPermissions(
		guildId: Snowflake,
		userId: Snowflake
	): PermissionsBitField | null {
		return this.state.members.get(memberKey(guildId, userId))?.permissions ?? null;
	}

	/**
	 * Resolves a retained member's effective permissions in a guild channel.
	 *
	 * @param channelId The channel in which to resolve permissions.
	 * @param userId The member's user ID.
	 * @returns The effective permissions, or `null` when required state is absent.
	 */
	public getChannelPermissions(
		channelId: Snowflake,
		userId: Snowflake
	): PermissionsBitField | null {
		const channel = this.state.channels.get(channelId);
		if (!channel?.isGuildBased()) return null;

		const member = this.state.members.get(memberKey(channel.guildId, userId));
		return member ? channel.permissionsFor(member) : null;
	}

	/**
	 * Suppresses replay notifications while keeping ordinary listener invocation synchronous.
	 *
	 * @param eventName The event being emitted.
	 * @param args The event's typed arguments.
	 * @returns Whether an event listener received the notification.
	 */
	public emit<K extends keyof ClientEvents>(
		eventName: K,
		...args: Extract<ClientEvents[K], unknown[]>
	): boolean;
	public emit(eventName: string | symbol, ...args: unknown[]): boolean;
	public emit(eventName: string | symbol, ...args: unknown[]): boolean {
		if (this._isReplaying) return false;
		return super.emit(eventName, ...args);
	}

	/**
	 * Accepts a gateway's shard ownership before any state reaches the client.
	 *
	 * @param assignment The shard IDs and total shard count declared by the gateway.
	 *
	 * @internal
	 */
	private _configureGateway(assignment: ShardAssignment): void {
		validateShardAssignment(assignment);

		// Guild ownership is derived from the shard count, so a new count invalidates the cache.
		const hasShardCountChanged =
			this._gatewayShardCount !== null &&
			this._gatewayShardCount !== assignment.shardCount;
		if (hasShardCountChanged) this.state.clear();

		this._gatewayShardCount = assignment.shardCount;
		this._expectedShardIds = new Set(assignment.shardIds);
	}

	/**
	 * Applies one gateway dispatch, suppressing application events for replayed history.
	 *
	 * @param data The dispatch and whether it is historical synchronization.
	 *
	 * @internal
	 */
	private _dispatchGatewayPacket(data: GatewayDispatch): void {
		this._isReplaying = data.replay ?? false;

		try {
			this._dispatchPacket(data.packet);
		} finally {
			this._isReplaying = false;
		}
	}

	/**
	 * Records the latest upstream heartbeat latency for one shard.
	 *
	 * @param data The measured shard and its latency.
	 *
	 * @internal
	 */
	private _recordHeartbeat(data: GatewayHeartbeat): void {
		const { shardId, latency } = data;

		this._pingsTotal += latency - (this._pings.get(shardId) ?? 0);
		this._pings.set(shardId, latency);
	}

	/**
	 * Tracks readiness separately from transport connectivity.
	 *
	 * @param event The transport or shard transition.
	 */
	private _handleGatewayEvent(event: GatewayLifecycle): void {
		const isSynchronizationLost =
			event.type === GatewayEvents.GatewaySyncStart ||
			event.type === GatewayEvents.GatewayDisconnect ||
			event.type === GatewayEvents.GatewayGap;

		if (isSynchronizationLost) {
			if (event.shardId === null) this._readyShardIds.clear();
			else this._readyShardIds.delete(event.shardId);

			this._status = ClientStatus.Connecting;
			this._readyTimestamp = null;
		}

		this.emit(event.type, event);

		if (event.type === GatewayEvents.GatewaySyncComplete && event.shardId !== null) {
			this._readyShardIds.add(event.shardId);
			this._markReadyIfComplete();
		}
	}

	/**
	 * Marks the client ready after every assigned shard finishes synchronization.
	 *
	 * @internal
	 */
	private _markReadyIfComplete(): void {
		if (this._status === ClientStatus.Ready) return;
		if (this._expectedShardIds.size === 0) return;

		for (const shardId of this._expectedShardIds) {
			if (!this._readyShardIds.has(shardId)) return;
		}

		this._status = ClientStatus.Ready;
		this._readyTimestamp = Date.now();
		void this.shard?.notifyReady();
		void this.emit(Events.Ready, this);
	}

	/**
	 * Emits a raw dispatch and invokes its normalized handler when one exists.
	 *
	 * @param packet The gateway dispatch to process.
	 *
	 * @internal
	 */
	private _dispatchPacket(packet: GatewayDispatchPayload): void {
		void this.emit(Events.Raw, packet);

		const Handler = WebsocketEventHandlers[packet.t];
		if (Handler) Handler(packet.d, this);
	}

	/**
	 * Normalizes and retains a user payload.
	 *
	 * @param data The raw user payload.
	 * @returns The normalized user structure.
	 *
	 * @internal
	 */
	private _upsertUser(data: Parameters<State["users"]["upsert"]>[1]): User {
		return this.state.users.upsert(data.id, data);
	}

	/**
	 * Normalizes and retains a guild payload.
	 *
	 * @param data The raw guild payload.
	 * @returns The normalized guild structure.
	 *
	 * @internal
	 */
	private _upsertGuild(data: Parameters<State["guilds"]["upsert"]>[1]): Guild {
		return this.state.guilds.upsert(data.id, data);
	}

	/**
	 * Normalizes and retains a role payload with its guild context.
	 *
	 * @param data The raw role payload.
	 * @param guildId The ID of the guild that owns the role.
	 * @returns The normalized role structure.
	 *
	 * @internal
	 */
	private _upsertRole(data: APIRole, guildId: Snowflake): Role {
		return this.state.upsertRole({ ...data, guild_id: guildId });
	}

	/**
	 * Normalizes and retains a member payload with its guild context.
	 *
	 * @param guildId The ID of the guild that contains the member.
	 * @param data The raw member payload.
	 * @returns The normalized member structure.
	 *
	 * @internal
	 */
	private _upsertMember(guildId: Snowflake, data: APIGuildMember): Member {
		return this.state.members.upsert(memberKey(guildId, data.user.id), {
			...data,
			guild_id: guildId
		});
	}

	/**
	 * Applies locally known member fields to a retained member.
	 *
	 * @param guildId The ID of the guild that contains the member.
	 * @param userId The member's user ID.
	 * @param data The raw member fields to apply.
	 * @returns The patched member, or `undefined` when it is not retained.
	 *
	 * @internal
	 */
	private _patchMember(
		guildId: Snowflake,
		userId: Snowflake,
		data: Partial<APIGuildMember>
	): Member | undefined {
		const member = this.state.members.peek(memberKey(guildId, userId));
		if (!member) return undefined;

		return patchStructure(member, { roles: data.roles ?? member.roles });
	}

	/**
	 * Normalizes and retains a channel payload.
	 *
	 * @param data The raw channel payload.
	 * @returns The normalized channel structure.
	 *
	 * @internal
	 */
	private _upsertChannel(data: APIChannel): Channel {
		return this.state.channels.upsert(data.id, data);
	}

	/**
	 * Applies locally known channel fields to a retained channel.
	 *
	 * @param channelId The ID of the channel to patch.
	 * @param data The raw channel fields to apply.
	 * @returns The patched channel, or `undefined` when it is not retained.
	 *
	 * @internal
	 */
	private _patchChannel(
		channelId: Snowflake,
		data: {
			parent_id?: Snowflake | null;
			permission_overwrites?: Parameters<typeof transformPermissionOverwrite>[0][];
			position?: number;
		}
	): Channel | undefined {
		const channel = this.state.channels.peek(channelId);
		if (!channel) return undefined;

		const patch: Record<string, unknown> = {};
		if ("parent_id" in data && "parentId" in channel) {
			patch.parentId = data.parent_id ?? null;
		}
		if (data.position !== undefined && "position" in channel) {
			patch.position = data.position;
		}
		if (data.permission_overwrites !== undefined && "permissionOverwrites" in channel) {
			patch.permissionOverwrites = new Map(
				data.permission_overwrites.map(overwrite => {
					const transformed = transformPermissionOverwrite(overwrite);
					return [transformed.id, transformed];
				})
			);
		}

		return patchStructure(channel, patch as Partial<Channel>);
	}

	/**
	 * Normalizes and retains a message payload.
	 *
	 * @param data The raw message payload.
	 * @returns The normalized message structure.
	 *
	 * @internal
	 */
	private _upsertMessage(data: Parameters<State["messages"]["upsert"]>[1]): Message {
		return this.state.messages.upsert(data.id, data);
	}

	/**
	 * Normalizes and retains a voice-state payload with its guild context.
	 *
	 * @param guildId The ID of the guild containing the voice state.
	 * @param data The raw voice-state payload.
	 * @returns The normalized voice-state structure.
	 *
	 * @internal
	 */
	private _upsertVoiceState(guildId: Snowflake, data: APIVoiceState): VoiceState {
		return this.state.voiceStates.upsert(memberKey(guildId, data.user_id), {
			...data,
			guild_id: guildId
		});
	}

	//#region Message Methods

	/**
	 * Resolves a message from retained state or fetches it from a channel.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to fetch.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The fetched message.
	 */
	public async fetchChannelMessage(
		channelId: string,
		messageId: string,
		options?: ClientRESTFetchOptions
	): Promise<Message> {
		const retained = options?.force ? undefined : this.state.messages.get(messageId);
		if (retained?.channelId === channelId) return retained;

		const message = await this.api.channels.getMessage(
			channelId,
			messageId,
			resolveRESTFetchOptions(options)
		);
		return this._upsertMessage(message);
	}

	/**
	 * Fetches the pinned messages from a channel.
	 *
	 * @param channelId The ID of the channel to fetch pinned messages from.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns A collection of the pinned messages in the channel, mapped by their IDs.
	 */
	public async fetchPinnedChannelMessages(
		channelId: string,
		options?: ClientRESTRequestOptions
	): Promise<Map<string, Message>> {
		const messages = await this.api.channels.getPins(channelId, options);
		const collection = new Map<string, Message>();

		for (const message of messages) collection.set(message.id, this._upsertMessage(message));

		return collection;
	}

	/**
	 * Fetches all users who reacted to a message with a specific emoji.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to fetch reactions for.
	 * @param emoji The emoji to fetch reactions for.
	 * @param query The query options for fetching the reactions.
	 * @param options Options for cancelling the REST request.
	 */
	public async fetchMessageReactions(
		channelId: string,
		messageId: string,
		emoji: string,
		query?: RESTGetAPIChannelMessageReactionUsersQuery,
		options?: ClientRESTRequestOptions
	): Promise<User[]> {
		const users = await this.api.channels.getMessageReactions(
			channelId,
			messageId,
			emoji,
			query,
			options
		);

		return users.map(user => this._upsertUser(user));
	}

	/**
	 * Deletes a reaction from a message for a specific user.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to delete the reaction from.
	 * @param emoji The emoji to delete the reaction for.
	 * @param userId The ID of the user to delete the reaction for.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the reaction has been deleted.
	 */
	public async deleteMessageReaction(
		channelId: string,
		messageId: string,
		emoji: string,
		userId: string,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.deleteUserMessageReaction(
			channelId,
			messageId,
			emoji,
			userId,
			options
		);
	}

	/**
	 * Deletes all reactions from a message.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to delete reactions from.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once all reactions have been deleted.
	 */
	public async deleteAllMessageReactions(
		channelId: string,
		messageId: string,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.deleteAllMessageReactions(channelId, messageId, options);
	}

	/**
	 * Deletes all reactions for a specific emoji from a message.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to delete reactions from.
	 * @param emoji The emoji to delete reactions for.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once all reactions for the specified emoji have been deleted.
	 */
	public async deleteAllMessageReactionsForEmoji(
		channelId: string,
		messageId: string,
		emoji: string,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.deleteAllMessageReactionsForEmoji(
			channelId,
			messageId,
			emoji,
			options
		);
	}

	/**
	 * Adds a reaction to a message for the current user.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to add the reaction to.
	 * @param emoji The emoji to add as a reaction.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the reaction has been added.
	 */
	public async addMessageReaction(
		channelId: string,
		messageId: string,
		emoji: string,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.addMessageReaction(channelId, messageId, emoji, options);
	}

	/**
	 * Deletes a reaction from a message for the current user.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to delete the reaction from.
	 * @param emoji The emoji to delete the reaction for.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the reaction has been deleted.
	 */
	public async deleteOwnMessageReaction(
		channelId: string,
		messageId: string,
		emoji: string,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.deleteOwnMessageReaction(channelId, messageId, emoji, options);
	}

	/**
	 * Creates a message in a channel.
	 *
	 * @param channelId The ID of the channel to create the message in.
	 * @param options The options for the message.
	 * @param requestOptions Options for cancelling the REST request.
	 * @returns The created message.
	 */
	public async createChannelMessage(
		channelId: string,
		options: CreateMessageOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.channels.createMessage(channelId, options, requestOptions);
		return this._upsertMessage(message);
	}

	/**
	 * Crossposts a message in a channel.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to crosspost.
	 * @param options Options for cancelling the REST request.
	 * @returns The crossposted message.
	 */
	public async crosspostChannelMessage(
		channelId: string,
		messageId: string,
		options?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.channels.crosspostMessage(channelId, messageId, options);
		return this._upsertMessage(message);
	}

	/**
	 * Edits a message in a channel.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to edit.
	 * @param options The options for editing the message.
	 * @param requestOptions Options for cancelling the REST request.
	 * @returns The edited message.
	 */
	public async editChannelMessage(
		channelId: string,
		messageId: string,
		options: EditMessageOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.channels.editMessage(
			channelId,
			messageId,
			options,
			requestOptions
		);

		return this._upsertMessage(message);
	}

	/**
	 * Deletes a message in a channel.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The deleted message if it was cached, or null if it was not.
	 */
	public async deleteChannelMessage(
		channelId: string,
		messageId: string,
		options?: ClientRESTAuditLogOptions
	): Promise<Message | null> {
		await this.api.channels.deleteMessage(channelId, messageId, options);

		const deleted = this.state.messages.get(messageId) ?? null;

		if (deleted) {
			this.state.messages.delete(messageId);
			return deleted;
		}

		return null;
	}

	/**
	 * Bulk deletes messages in a channel.
	 *
	 * @param channelId The ID of the channel the messages are in.
	 * @param messageIds The IDs of the messages to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A collection of the deleted messages that were cached, mapped by their IDs.
	 */
	public async bulkDeleteChannelMessages(
		channelId: string,
		messageIds: string[],
		options?: ClientRESTAuditLogOptions
	): Promise<Map<string, Message>> {
		await this.api.channels.bulkDeleteMessages(channelId, messageIds, options);

		const deleted = new Map<string, Message>();

		for (const messageId of messageIds) {
			const message = this.state.messages.get(messageId);

			if (message) {
				this.state.messages.delete(messageId);
				deleted.set(messageId, message);
			}
		}

		return deleted;
	}

	/**
	 * Pins a message in a channel.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to pin.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The pinned message if it was cached, or null if it was not.
	 */
	public async pinChannelMessage(
		channelId: string,
		messageId: string,
		options?: ClientRESTAuditLogOptions
	): Promise<Message | null> {
		await this.api.channels.pinMessage(channelId, messageId, options);
		return this.state.messages.get(messageId) ?? null;
	}

	/**
	 * Unpins a message in a channel.
	 *
	 * @param channelId The ID of the channel the message is in.
	 * @param messageId The ID of the message to unpin.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The unpinned message if it was cached, or null if it was not.
	 */
	public async unpinChannelMessage(
		channelId: string,
		messageId: string,
		options?: ClientRESTAuditLogOptions
	): Promise<Message | null> {
		await this.api.channels.unpinMessage(channelId, messageId, options);
		return this.state.messages.get(messageId) ?? null;
	}

	//#endregion Message Methods

	//#region Channel Methods

	/**
	 * Resolves a channel from retained state or fetches and retains it.
	 *
	 * @param channelId The ID of the channel to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched channel.
	 */
	public async fetchChannel(
		channelId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<Channel> {
		if (!options?.force) {
			const retained = this.state.channels.get(channelId);
			if (retained) return retained;
		}

		const data = await this.api.channels.get(channelId, resolveRESTFetchOptions(options));
		const cached = this.state.channels.peek(channelId);
		const guildId = cached?.isGuildBased() ? cached.guildId : undefined;

		return this._upsertChannel(resolveAPIChannelPayload(data, guildId));
	}

	/**
	 * Fetches a member's computed channel permissions from Discord.
	 *
	 * @remarks
	 * Always requests Discord without reading or modifying retained state.
	 * Threads use their parent's overwrites. Requires ViewChannel, plus Connect
	 * for voice and stage channels.
	 * @param channelId The ID of the channel in which to resolve permissions.
	 * @param userId The ID of the user whose permissions should be fetched.
	 * @param query Options controlling implicit permission masking.
	 * @param options Options for cancelling the REST request.
	 * @returns The computed permissions returned by Discord.
	 */
	public async fetchChannelMemberPermissions(
		channelId: Snowflake,
		userId: Snowflake,
		query?: ClientChannelPermissionsQuery,
		options?: ClientRESTRequestOptions
	): Promise<PermissionsBitField> {
		const search = new URLSearchParams();
		if (query?.implicit !== undefined) search.set("implicit", String(query.implicit));

		const data = (await this.rest.get(`/channels/${channelId}/permissions/member/${userId}`, {
			...options,
			query: search
		})) as APIPermissionsResponse;

		return new PermissionsBitField(BigInt(data.permissions));
	}

	/**
	 * Fetches a role's computed channel permissions, including @everyone, from Discord.
	 *
	 * @remarks
	 * Always requests Discord without reading or modifying retained state.
	 * Threads use their parent's overwrites. Requires ViewChannel, plus Connect
	 * for voice and stage channels.
	 * Other roles and member-specific restrictions are not included.
	 * @param channelId The ID of the channel in which to resolve permissions.
	 * @param roleId The ID of the role whose permissions should be fetched.
	 * @param query Options controlling implicit permission masking.
	 * @param options Options for cancelling the REST request.
	 * @returns The computed permissions returned by Discord.
	 */
	public async fetchChannelRolePermissions(
		channelId: Snowflake,
		roleId: Snowflake,
		query?: ClientChannelPermissionsQuery,
		options?: ClientRESTRequestOptions
	): Promise<PermissionsBitField> {
		const search = new URLSearchParams();
		if (query?.implicit !== undefined) search.set("implicit", String(query.implicit));

		const data = (await this.rest.get(`/channels/${channelId}/permissions/role/${roleId}`, {
			...options,
			query: search
		})) as APIPermissionsResponse;

		return new PermissionsBitField(BigInt(data.permissions));
	}

	/**
	 * Edits a channel and updates its cached representation.
	 *
	 * @param channelId The ID of the channel to edit.
	 * @param body The channel fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated channel.
	 */
	public async editChannel(
		channelId: Snowflake,
		body: RESTPatchAPIChannelJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Channel> {
		const data = await this.api.channels.edit(channelId, body, options);
		const cached = this.state.channels.peek(channelId);
		const guildId = cached?.isGuildBased() ? cached.guildId : undefined;

		return this._upsertChannel(resolveAPIChannelPayload(data, guildId));
	}

	/**
	 * Deletes or closes a channel and clears its cached dependent data.
	 *
	 * @remarks Discord returns the channel as it existed when deleted. This method
	 * returns that final representation rather than a potentially stale cached object.
	 * @param channelId The ID of the channel to delete or close.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The channel returned by Discord after deletion.
	 */
	public async deleteChannel(
		channelId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<Channel> {
		const data = await this.api.channels.delete(channelId, options);
		const cached = this.state.channels.peek(channelId);
		const guildId = cached?.isGuildBased() ? cached.guildId : undefined;
		const channel = transformChannel(this, resolveAPIChannelPayload(data, guildId));

		this.state.evictChannel(channelId);
		return channel;
	}

	/**
	 * Fetches messages from a channel and inserts or updates them in the message cache.
	 *
	 * @param channelId The ID of the channel whose messages should be fetched.
	 * @param query Query parameters controlling the message range and limit.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The fetched messages, mapped by message ID.
	 */
	public async fetchChannelMessages(
		channelId: Snowflake,
		query?: RESTGetAPIChannelMessagesQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Message>> {
		const messages = await this.api.channels.getMessages(channelId, query, options);
		const collection = new Map<Snowflake, Message>();

		for (const message of messages) collection.set(message.id, this._upsertMessage(message));

		return collection;
	}

	/**
	 * Triggers a typing indicator in a channel.
	 *
	 * @param channelId The ID of the channel in which to show the indicator.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once Discord accepts the indicator.
	 */
	public async triggerTypingIndicator(
		channelId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.showTyping(channelId, options);
	}

	/**
	 * Follows an announcement channel into another channel.
	 *
	 * @param channelId The ID of the announcement channel to follow.
	 * @param webhookChannelId The ID of the destination channel.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns Information about the webhook Discord created.
	 */
	public async followAnnouncementChannel(
		channelId: Snowflake,
		webhookChannelId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<FollowedChannel> {
		const followed = await this.api.channels.followAnnouncements(
			channelId,
			webhookChannelId,
			options
		);

		return transformFollowedChannel(followed);
	}

	/**
	 * Creates an invite for a channel.
	 *
	 * @param channelId The ID of the channel for which to create the invite.
	 * @param body The invite configuration.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created invite.
	 */
	public async createChannelInvite(
		channelId: Snowflake,
		body: RESTPostAPIChannelInviteJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Invite> {
		const invite = await this.api.channels.createInvite(channelId, body, options);

		return transformInvite(this, invite);
	}

	/**
	 * Fetches every invite for a channel.
	 *
	 * @param channelId The ID of the channel whose invites should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched invites, mapped by invite code.
	 */
	public async fetchChannelInvites(
		channelId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<string, Invite>> {
		const invites = await this.api.channels.getInvites(channelId, options);
		const collection = new Map<string, Invite>();

		for (const invite of invites) collection.set(invite.code, transformInvite(this, invite));

		return collection;
	}

	/**
	 * Creates a thread in a channel and inserts it into the channel cache.
	 *
	 * @param channelId The ID of the channel in which to create the thread.
	 * @param body The thread configuration.
	 * @param messageId The ID of the message from which to start the thread, when applicable.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created thread.
	 */
	public async createChannelThread(
		channelId: Snowflake,
		body: RESTPostAPIChannelThreadsJSONBody,
		messageId?: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<ThreadChannel> {
		const data = await this.api.channels.createThread(channelId, body, messageId, options);
		const parent = this.state.channels.peek(channelId);
		const guildId = parent?.isGuildBased() ? parent.guildId : undefined;
		const thread = this._upsertChannel(resolveAPIChannelPayload(data, guildId));

		if (!thread.isThread())
			throw new Error(`Discord returned non-thread channel ${thread.id}.`);

		return thread;
	}

	/**
	 * Creates a post in a forum or media channel and inserts it into the channel cache.
	 *
	 * @param channelId The ID of the forum or media channel.
	 * @param body The thread and initial message configuration, including optional files.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created thread.
	 */
	public async createForumThread(
		channelId: Snowflake,
		body: StartForumThreadOptions,
		options?: ClientRESTAuditLogOptions
	): Promise<ThreadChannel> {
		const data = await this.api.channels.createForumThread(channelId, body, options);
		const parent = this.state.channels.peek(channelId);
		const guildId = parent?.isGuildBased() ? parent.guildId : undefined;
		const thread = this._upsertChannel(resolveAPIChannelPayload(data, guildId));

		if (!thread.isThread())
			throw new Error(`Discord returned non-thread channel ${thread.id}.`);

		return thread;
	}

	/**
	 * Fetches archived threads from a channel and inserts them into the channel cache.
	 *
	 * @param channelId The ID of the channel whose archived threads should be fetched.
	 * @param archivedStatus Whether to fetch public or private archived threads.
	 * @param query Pagination options for the archived thread request.
	 * @param options Options for cancelling the REST request.
	 * @returns The normalized thread list.
	 */
	public async fetchArchivedThreads(
		channelId: Snowflake,
		archivedStatus: "private" | "public",
		query?: RESTGetAPIChannelThreadsArchivedQuery,
		options?: ClientRESTRequestOptions
	): Promise<ClientThreadList> {
		const data = await this.api.channels.getArchivedThreads(
			channelId,
			archivedStatus,
			query,
			options
		);

		return this.createThreadList(channelId, data);
	}

	/**
	 * Fetches private archived threads joined by the current user.
	 *
	 * @param channelId The ID of the channel whose joined threads should be fetched.
	 * @param query Pagination options for the archived thread request.
	 * @param options Options for cancelling the REST request.
	 * @returns The normalized thread list.
	 */
	public async fetchJoinedPrivateArchivedThreads(
		channelId: Snowflake,
		query?: RESTGetAPIChannelThreadsArchivedQuery,
		options?: ClientRESTRequestOptions
	): Promise<ClientThreadList> {
		const data = await this.api.channels.getJoinedPrivateArchivedThreads(
			channelId,
			query,
			options
		);

		return this.createThreadList(channelId, data);
	}

	/**
	 * Creates a webhook in a channel.
	 *
	 * @param channelId The ID of the channel in which to create the webhook.
	 * @param body The webhook data to create.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created webhook.
	 */
	public async createChannelWebhook(
		channelId: Snowflake,
		body: RESTPostAPIChannelWebhookJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Webhook> {
		const webhook = await this.api.channels.createWebhook(channelId, body, options);

		return transformWebhook(this, webhook);
	}

	/**
	 * Fetches every webhook in a channel.
	 *
	 * @param channelId The ID of the channel whose webhooks should be fetched.
	 * @returns The fetched webhooks, mapped by webhook ID.
	 */
	public async fetchChannelWebhooks(channelId: Snowflake): Promise<Map<Snowflake, Webhook>> {
		const webhooks = await this.api.channels.getWebhooks(channelId);
		const collection = new Map<Snowflake, Webhook>();

		for (const webhook of webhooks)
			collection.set(webhook.id, transformWebhook(this, webhook));

		return collection;
	}

	/**
	 * Creates or replaces a channel permission overwrite.
	 *
	 * @param channelId The ID of the channel that owns the overwrite.
	 * @param overwriteId The ID of the role or user targeted by the overwrite.
	 * @param body The overwrite permissions and target type.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The permission overwrite accepted by Discord.
	 */
	public async editChannelPermissionOverwrite(
		channelId: Snowflake,
		overwriteId: Snowflake,
		body: RESTPutAPIChannelPermissionJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<PermissionOverwrite> {
		await this.api.channels.editPermissionOverwrite(channelId, overwriteId, body, options);

		const overwrite = transformPermissionOverwrite({
			id: overwriteId,
			type: body.type,
			allow: body.allow ?? "0",
			deny: body.deny ?? "0"
		});
		const channel = this.state.channels.peek(channelId);
		if (channel && "permissionOverwrites" in channel) {
			const overwrites = channel.permissionOverwrites;
			this._patchChannel(channelId, {
				permission_overwrites: [
					...[...overwrites.values()]
						.filter(entry => entry.id !== overwriteId)
						.map(entry => ({
							id: entry.id,
							type: entry.type,
							allow: entry.allow.bitField.toString(),
							deny: entry.deny.bitField.toString()
						})),
					{
						id: overwriteId,
						type: body.type,
						allow: body.allow ?? "0",
						deny: body.deny ?? "0"
					}
				]
			});
		}

		return overwrite;
	}

	/**
	 * Deletes a channel permission overwrite.
	 *
	 * @param channelId The ID of the channel that owns the overwrite.
	 * @param overwriteId The ID of the role or user targeted by the overwrite.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The previous cached overwrite, or null when it was not cached.
	 */
	public async deleteChannelPermissionOverwrite(
		channelId: Snowflake,
		overwriteId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<PermissionOverwrite | null> {
		const channel = this.state.channels.peek(channelId);
		const overwrite =
			channel && "permissionOverwrites" in channel
				? (channel.permissionOverwrites.get(overwriteId) ?? null)
				: null;

		await this.api.channels.deletePermissionOverwrite(channelId, overwriteId, options);
		if (channel && "permissionOverwrites" in channel) {
			const overwrites = channel.permissionOverwrites;
			this._patchChannel(channelId, {
				permission_overwrites: [...overwrites.values()]
					.filter(entry => entry.id !== overwriteId)
					.map(entry => ({
						id: entry.id,
						type: entry.type,
						allow: entry.allow.bitField.toString(),
						deny: entry.deny.bitField.toString()
					}))
			});
		}

		return overwrite;
	}

	/**
	 * Sends a soundboard sound in a voice channel.
	 *
	 * @param channelId The ID of the voice channel in which to send the sound.
	 * @param body The soundboard sound to send and optional source guild.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves after Discord accepts the sound.
	 */
	public async sendChannelSoundboardSound(
		channelId: Snowflake,
		body: RESTPostAPISoundboardSendSoundJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.channels.sendSoundboardSound(channelId, body, options);
	}

	/**
	 * Adds a recipient to a group DM channel.
	 *
	 * @param channelId The ID of the group DM channel.
	 * @param userId The ID of the user to add.
	 * @param body The recipient's access token and optional nickname.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached channel, or null when the channel is not cached.
	 */
	public async addGroupDMRecipient(
		channelId: Snowflake,
		userId: Snowflake,
		body: RESTPutAPIChannelRecipientJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Channel | null> {
		await this.api.channels.addGroupDMRecipient(channelId, userId, body, options);

		return this.state.channels.get(channelId) ?? null;
	}

	/**
	 * Removes a recipient from a group DM channel.
	 *
	 * @param channelId The ID of the group DM channel.
	 * @param userId The ID of the user to remove.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached channel, or null when the channel is not cached.
	 */
	public async removeGroupDMRecipient(
		channelId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Channel | null> {
		await this.api.channels.removeGroupDMRecipient(channelId, userId, options);

		return this.state.channels.get(channelId) ?? null;
	}

	//#endregion Channel Methods

	//#region Application Command Methods

	/**
	 * Fetches all global application commands.
	 *
	 * @param applicationId The ID of the application whose commands should be fetched.
	 * @param query Query parameters that control localization of the returned commands.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched commands, mapped by command ID.
	 */
	public async fetchGlobalApplicationCommands(
		applicationId: Snowflake,
		query?: RESTGetAPIApplicationCommandsQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, ApplicationCommand>> {
		const commands = await this.api.applicationCommands.getGlobalCommands(
			applicationId,
			query,
			options
		);

		return this.createApplicationCommandCollection(commands);
	}

	/**
	 * Creates a global application command.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param body The command data to create.
	 * @param options Options for cancelling the REST request.
	 * @returns The created command.
	 */
	public async createGlobalApplicationCommand(
		applicationId: Snowflake,
		body: RESTPostAPIApplicationCommandsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationCommand> {
		const command = await this.api.applicationCommands.createGlobalCommand(
			applicationId,
			body,
			options
		);

		return transformApplicationCommand(command);
	}

	/**
	 * Fetches a global application command.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param commandId The ID of the command to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched command.
	 */
	public async fetchGlobalApplicationCommand(
		applicationId: Snowflake,
		commandId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationCommand> {
		const command = await this.api.applicationCommands.getGlobalCommand(
			applicationId,
			commandId,
			options
		);

		return transformApplicationCommand(command);
	}

	/**
	 * Edits a global application command.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param commandId The ID of the command to edit.
	 * @param body The command fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated command.
	 */
	public async editGlobalApplicationCommand(
		applicationId: Snowflake,
		commandId: Snowflake,
		body: RESTPatchAPIApplicationCommandJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationCommand> {
		const command = await this.api.applicationCommands.editGlobalCommand(
			applicationId,
			commandId,
			body,
			options
		);

		return transformApplicationCommand(command);
	}

	/**
	 * Deletes a global application command.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param commandId The ID of the command to delete.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the command has been deleted.
	 */
	public async deleteGlobalApplicationCommand(
		applicationId: Snowflake,
		commandId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.applicationCommands.deleteGlobalCommand(
			applicationId,
			commandId,
			options
		);
	}

	/**
	 * Replaces every global application command.
	 *
	 * @param applicationId The ID of the application whose commands should be replaced.
	 * @param body The complete set of commands to register.
	 * @param options Options for cancelling the REST request.
	 * @returns The registered commands, mapped by command ID.
	 */
	public async bulkOverwriteGlobalApplicationCommands(
		applicationId: Snowflake,
		body: RESTPutAPIApplicationCommandsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, ApplicationCommand>> {
		const commands = await this.api.applicationCommands.bulkOverwriteGlobalCommands(
			applicationId,
			body,
			options
		);

		return this.createApplicationCommandCollection(commands);
	}

	/**
	 * Fetches all application commands registered in a guild.
	 *
	 * @param applicationId The ID of the application that owns the commands.
	 * @param guildId The ID of the guild whose commands should be fetched.
	 * @param query Query parameters that control localization of the returned commands.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched commands, mapped by command ID.
	 */
	public async fetchGuildApplicationCommands(
		applicationId: Snowflake,
		guildId: Snowflake,
		query?: RESTGetAPIApplicationGuildCommandsQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, ApplicationCommand>> {
		const commands = await this.api.applicationCommands.getGuildCommands(
			applicationId,
			guildId,
			query,
			options
		);

		return this.createApplicationCommandCollection(commands);
	}

	/**
	 * Creates an application command in a guild.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param guildId The ID of the guild in which to create the command.
	 * @param body The command data to create.
	 * @param options Options for cancelling the REST request.
	 * @returns The created command.
	 */
	public async createGuildApplicationCommand(
		applicationId: Snowflake,
		guildId: Snowflake,
		body: RESTPostAPIApplicationGuildCommandsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationCommand> {
		const command = await this.api.applicationCommands.createGuildCommand(
			applicationId,
			guildId,
			body,
			options
		);

		return transformApplicationCommand(command);
	}

	/**
	 * Fetches an application command registered in a guild.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param guildId The ID of the guild in which the command is registered.
	 * @param commandId The ID of the command to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched command.
	 */
	public async fetchGuildApplicationCommand(
		applicationId: Snowflake,
		guildId: Snowflake,
		commandId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationCommand> {
		const command = await this.api.applicationCommands.getGuildCommand(
			applicationId,
			guildId,
			commandId,
			options
		);

		return transformApplicationCommand(command);
	}

	/**
	 * Edits an application command registered in a guild.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param guildId The ID of the guild in which the command is registered.
	 * @param commandId The ID of the command to edit.
	 * @param body The command fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated command.
	 */
	public async editGuildApplicationCommand(
		applicationId: Snowflake,
		guildId: Snowflake,
		commandId: Snowflake,
		body: RESTPatchAPIApplicationGuildCommandJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationCommand> {
		const command = await this.api.applicationCommands.editGuildCommand(
			applicationId,
			guildId,
			commandId,
			body,
			options
		);

		return transformApplicationCommand(command);
	}

	/**
	 * Deletes an application command registered in a guild.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param guildId The ID of the guild in which the command is registered.
	 * @param commandId The ID of the command to delete.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the command has been deleted.
	 */
	public async deleteGuildApplicationCommand(
		applicationId: Snowflake,
		guildId: Snowflake,
		commandId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.applicationCommands.deleteGuildCommand(
			applicationId,
			guildId,
			commandId,
			options
		);
	}

	/**
	 * Replaces every application command registered in a guild.
	 *
	 * @param applicationId The ID of the application that owns the commands.
	 * @param guildId The ID of the guild whose commands should be replaced.
	 * @param body The complete set of commands to register.
	 * @param options Options for cancelling the REST request.
	 * @returns The registered commands, mapped by command ID.
	 */
	public async bulkOverwriteGuildApplicationCommands(
		applicationId: Snowflake,
		guildId: Snowflake,
		body: RESTPutAPIApplicationGuildCommandsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, ApplicationCommand>> {
		const commands = await this.api.applicationCommands.bulkOverwriteGuildCommands(
			applicationId,
			guildId,
			body,
			options
		);

		return this.createApplicationCommandCollection(commands);
	}

	/**
	 * Fetches permissions for an application command in a guild.
	 *
	 * @param applicationId The ID of the application that owns the command.
	 * @param guildId The ID of the guild in which the command is registered.
	 * @param commandId The ID of the command whose permissions should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The command's guild permissions.
	 */
	public async fetchGuildApplicationCommandPermissions(
		applicationId: Snowflake,
		guildId: Snowflake,
		commandId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<GuildApplicationCommandPermissions> {
		const permissions = await this.api.applicationCommands.getGuildCommandPermissions(
			applicationId,
			guildId,
			commandId,
			options
		);

		return transformGuildApplicationCommandPermissions(permissions);
	}

	/**
	 * Fetches permissions for every application command in a guild.
	 *
	 * @param applicationId The ID of the application that owns the commands.
	 * @param guildId The ID of the guild whose command permissions should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The command permissions, mapped by command ID.
	 */
	public async fetchGuildApplicationCommandsPermissions(
		applicationId: Snowflake,
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, GuildApplicationCommandPermissions>> {
		const permissions = await this.api.applicationCommands.getGuildCommandsPermissions(
			applicationId,
			guildId,
			options
		);
		const collection = new Map<Snowflake, GuildApplicationCommandPermissions>();

		for (const entry of permissions) {
			collection.set(entry.id, transformGuildApplicationCommandPermissions(entry));
		}

		return collection;
	}

	/**
	 * Edits permissions for an application command in a guild.
	 *
	 * @remarks Discord requires a bearer token with the `applications.commands.permissions.update`
	 * scope for this endpoint. A bot token cannot be used in place of `userToken`.
	 * @param userToken The OAuth2 bearer token authorizing the permission update.
	 * @param applicationId The ID of the application that owns the command.
	 * @param guildId The ID of the guild in which the command is registered.
	 * @param commandId The ID of the command whose permissions should be edited.
	 * @param body The complete command permission configuration.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated command permissions.
	 */
	public async editGuildApplicationCommandPermissions(
		userToken: string,
		applicationId: Snowflake,
		guildId: Snowflake,
		commandId: Snowflake,
		body: RESTPutAPIApplicationCommandPermissionsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<GuildApplicationCommandPermissions> {
		const permissions = await this.api.applicationCommands.editGuildCommandPermissions(
			userToken,
			applicationId,
			guildId,
			commandId,
			body,
			options
		);

		return transformGuildApplicationCommandPermissions(permissions);
	}

	//#endregion Application Command Methods

	//#region Application Methods

	/**
	 * Fetches the application associated with the current bot user.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns The current application.
	 */
	public async fetchCurrentApplication(
		options?: ClientRESTRequestOptions
	): Promise<Application> {
		const application = await this.api.applications.getCurrent(options);
		return transformApplication(this, application);
	}

	/**
	 * Edits the application associated with the current bot user.
	 *
	 * @param body The application fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated application.
	 */
	public async editCurrentApplication(
		body: RESTPatchCurrentApplicationJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Application> {
		const application = await this.api.applications.editCurrent(body, options);
		return transformApplication(this, application);
	}

	/**
	 * Fetches every emoji owned by an application.
	 *
	 * @param applicationId The ID of the application whose emojis should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched emojis, mapped by emoji ID.
	 */
	public async fetchApplicationEmojis(
		applicationId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Emoji>> {
		const { items } = await this.api.applications.getEmojis(applicationId, options);
		const collection = new Map<Snowflake, Emoji>();

		for (const emoji of items) collection.set(emoji.id, transformEmoji(this, emoji));

		return collection;
	}

	/**
	 * Fetches an emoji owned by an application.
	 *
	 * @param applicationId The ID of the application that owns the emoji.
	 * @param emojiId The ID of the emoji to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched emoji.
	 */
	public async fetchApplicationEmoji(
		applicationId: Snowflake,
		emojiId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Emoji> {
		const emoji = await this.api.applications.getEmoji(applicationId, emojiId, options);

		return transformEmoji(this, emoji);
	}

	/**
	 * Creates an emoji owned by an application.
	 *
	 * @param applicationId The ID of the application that will own the emoji.
	 * @param body The emoji data to create.
	 * @param options Options for cancelling the REST request.
	 * @returns The created emoji.
	 */
	public async createApplicationEmoji(
		applicationId: Snowflake,
		body: RESTPostAPIApplicationEmojiJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Emoji> {
		const emoji = await this.api.applications.createEmoji(applicationId, body, options);

		return transformEmoji(this, emoji);
	}

	/**
	 * Edits an emoji owned by an application.
	 *
	 * @param applicationId The ID of the application that owns the emoji.
	 * @param emojiId The ID of the emoji to edit.
	 * @param body The emoji fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated emoji.
	 */
	public async editApplicationEmoji(
		applicationId: Snowflake,
		emojiId: Snowflake,
		body: RESTPatchAPIApplicationEmojiJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Emoji> {
		const emoji = await this.api.applications.editEmoji(
			applicationId,
			emojiId,
			body,
			options
		);

		return transformEmoji(this, emoji);
	}

	/**
	 * Deletes an emoji owned by an application.
	 *
	 * @param applicationId The ID of the application that owns the emoji.
	 * @param emojiId The ID of the emoji to delete.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the emoji has been deleted.
	 */
	public async deleteApplicationEmoji(
		applicationId: Snowflake,
		emojiId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.applications.deleteEmoji(applicationId, emojiId, options);
	}

	/**
	 * Fetches a running embedded activity instance.
	 *
	 * @param applicationId The ID of the application that owns the activity.
	 * @param instanceId The activity instance ID.
	 * @param options Options for cancelling the REST request.
	 * @returns The normalized activity instance.
	 */
	public async fetchApplicationActivityInstance(
		applicationId: Snowflake,
		instanceId: string,
		options?: ClientRESTRequestOptions
	): Promise<ActivityInstance> {
		const instance = await this.api.applications.getActivityInstance(
			applicationId,
			instanceId,
			options
		);

		return transformActivityInstance(instance);
	}

	//#endregion Application Methods

	//#region Gateway Methods

	/**
	 * Fetches the URL used to connect to Discord's gateway.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns Discord's gateway connection information.
	 */
	public async fetchGatewayInfo(options?: ClientRESTRequestOptions): Promise<GatewayInfo> {
		const gateway = await this.api.gateway.get(options);
		return transformGatewayInfo(gateway);
	}

	/**
	 * Fetches gateway information and session-start limits for the current bot.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns Discord's bot gateway connection information.
	 */
	public async fetchGatewayBotInfo(options?: ClientRESTRequestOptions): Promise<GatewayInfo> {
		const gateway = await this.api.gateway.getBot(options);
		return transformGatewayInfo(gateway);
	}

	//#endregion Gateway Methods

	//#region Invite Methods

	/**
	 * Fetches an invite by code.
	 *
	 * @param code The invite code, without the Discord invite URL.
	 * @param query Options controlling counts and scheduled-event data in the response.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched invite.
	 */
	public async fetchInvite(
		code: string,
		query?: RESTGetAPIInviteQuery,
		options?: ClientRESTRequestOptions
	): Promise<Invite> {
		const invite = await this.api.invites.get(code, query, options);
		return transformInvite(this, invite);
	}

	/**
	 * Deletes an invite by code.
	 *
	 * @param code The invite code, without the Discord invite URL.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The deleted invite.
	 */
	public async deleteInvite(code: string, options?: ClientRESTAuditLogOptions): Promise<Invite> {
		const invite = await this.api.invites.delete(code, options);

		return transformInvite(this, invite);
	}

	//#endregion Invite Methods

	//#region Interaction Methods

	/**
	 * Creates a follow-up message for an interaction.
	 *
	 * @param interaction The interaction to follow up on.
	 * @param body The follow-up message payload and optional files.
	 * @param options Options for cancelling the REST request.
	 * @returns The created follow-up message.
	 */
	public async createInteractionFollowUp(
		interaction: BaseInteraction,
		body: CreateInteractionFollowUpResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	public async createInteractionFollowUp(
		applicationId: Snowflake,
		interactionToken: string,
		body: CreateInteractionFollowUpResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	public async createInteractionFollowUp(
		interactionOrApplicationId: BaseInteraction | Snowflake,
		tokenOrBody: string | CreateInteractionFollowUpResponseOptions,
		bodyOrOptions?: CreateInteractionFollowUpResponseOptions | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<Message> {
		const interaction =
			typeof interactionOrApplicationId === "string" ? null : interactionOrApplicationId;
		const applicationId = interaction
			? interaction.applicationId
			: (interactionOrApplicationId as Snowflake);
		const interactionToken = interaction ? interaction.token : (tokenOrBody as string);
		const body = (
			interaction ? tokenOrBody : bodyOrOptions
		) as CreateInteractionFollowUpResponseOptions;
		const options = (interaction ? bodyOrOptions : requestOptions) as
			ClientRESTRequestOptions | undefined;
		const message = await this.api.interactions.followUp(
			applicationId,
			interactionToken,
			body,
			options
		);

		const result = this._upsertMessage(
			interaction ? { ...message, guild_id: interaction.guildId } : message
		);
		if (interaction) interaction.replied = true;
		return result;
	}

	/**
	 * Edits an interaction response message.
	 *
	 * @param interaction The interaction whose response should be edited.
	 * @param body The response message fields and optional files to update.
	 * @param messageId The follow-up message ID, or `@original` for the initial reply.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated interaction response message.
	 */
	public async editInteractionReply(
		interaction: BaseInteraction,
		body: EditInteractionResponseOptions,
		messageId?: Snowflake | "@original",
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	public async editInteractionReply(
		applicationId: Snowflake,
		interactionToken: string,
		body: EditInteractionResponseOptions,
		messageId?: Snowflake | "@original",
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	public async editInteractionReply(
		interactionOrApplicationId: BaseInteraction | Snowflake,
		tokenOrBody: string | EditInteractionResponseOptions,
		bodyOrMessageId?: EditInteractionResponseOptions | Snowflake | "@original",
		messageIdOrOptions?: Snowflake | "@original" | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<Message> {
		const interaction =
			typeof interactionOrApplicationId === "string" ? null : interactionOrApplicationId;
		const applicationId = interaction
			? interaction.applicationId
			: (interactionOrApplicationId as Snowflake);
		const interactionToken = interaction ? interaction.token : (tokenOrBody as string);
		const body = (
			interaction ? tokenOrBody : bodyOrMessageId
		) as EditInteractionResponseOptions;
		const messageId = (interaction ? bodyOrMessageId : messageIdOrOptions) as
			Snowflake | "@original" | undefined;
		const options = (interaction ? messageIdOrOptions : requestOptions) as
			ClientRESTRequestOptions | undefined;
		const message = await this.api.interactions.editReply(
			applicationId,
			interactionToken,
			body,
			messageId,
			options
		);

		const result = this._upsertMessage(
			interaction ? { ...message, guild_id: interaction.guildId } : message
		);
		if (interaction) interaction.replied = true;
		return result;
	}

	/**
	 * Edits an interaction follow-up message.
	 *
	 * @param interaction The interaction that owns the follow-up.
	 * @param messageId The follow-up message ID.
	 * @param body The response message fields and optional files to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated follow-up message.
	 */
	public async editInteractionFollowUp(
		interaction: BaseInteraction,
		messageId: Snowflake,
		body: EditInteractionResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	public async editInteractionFollowUp(
		applicationId: Snowflake,
		interactionToken: string,
		messageId: Snowflake,
		body: EditInteractionResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	public async editInteractionFollowUp(
		interactionOrApplicationId: BaseInteraction | Snowflake,
		tokenOrMessageId: string,
		messageIdOrBody: Snowflake | EditInteractionResponseOptions,
		bodyOrOptions?: EditInteractionResponseOptions | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<Message> {
		if (typeof interactionOrApplicationId !== "string") {
			return this.editInteractionReply(
				interactionOrApplicationId,
				messageIdOrBody as EditInteractionResponseOptions,
				tokenOrMessageId,
				bodyOrOptions as ClientRESTRequestOptions | undefined
			);
		}

		return this.editInteractionReply(
			interactionOrApplicationId,
			tokenOrMessageId,
			bodyOrOptions as EditInteractionResponseOptions,
			messageIdOrBody as Snowflake,
			requestOptions
		);
	}

	/**
	 * Fetches the original response to an interaction.
	 *
	 * @param applicationId The ID of the application that received the interaction.
	 * @param interactionToken The interaction token.
	 * @param options Options for cancelling the REST request.
	 * @returns The original interaction response message.
	 */
	public async fetchOriginalInteractionReply(
		applicationId: Snowflake,
		interactionToken: string,
		options?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.interactions.getOriginalReply(
			applicationId,
			interactionToken,
			options
		);

		return this._upsertMessage(message);
	}

	/**
	 * Deletes an interaction response message.
	 *
	 * @param applicationId The ID of the application that received the interaction.
	 * @param interactionToken The interaction token.
	 * @param messageId The follow-up message ID, or `@original` for the initial reply.
	 * @param options Options for cancelling the REST request.
	 * @returns The removed cached message, or null when its ID was unavailable or uncached.
	 */
	public async deleteInteractionReply(
		applicationId: Snowflake,
		interactionToken: string,
		messageId?: Snowflake | "@original",
		options?: ClientRESTRequestOptions
	): Promise<Message | null> {
		await this.api.interactions.deleteReply(
			applicationId,
			interactionToken,
			messageId,
			options
		);

		if (!messageId || messageId === "@original") return null;
		const message = this.state.messages.peek(messageId) ?? null;
		this.state.messages.delete(messageId);
		return message;
	}

	/**
	 * Deletes an interaction follow-up message.
	 *
	 * @param applicationId The ID of the application that received the interaction.
	 * @param interactionToken The interaction token.
	 * @param messageId The follow-up message ID.
	 * @param options Options for cancelling the REST request.
	 * @returns The removed retained message, or null when it was not retained.
	 */
	public async deleteInteractionFollowUp(
		applicationId: Snowflake,
		interactionToken: string,
		messageId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Message | null> {
		return this.deleteInteractionReply(applicationId, interactionToken, messageId, options);
	}

	/**
	 * Sends Discord's deprecated premium-required interaction response.
	 *
	 * @deprecated Use a premium-style button in a normal interaction response.
	 * @param interaction The interaction to reply to.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once Discord accepts the response.
	 */
	public async sendInteractionPremiumRequired(
		interaction: BaseInteraction,
		options?: ClientRESTRequestOptions
	): Promise<void>;
	public async sendInteractionPremiumRequired(
		interactionId: Snowflake,
		interactionToken: string,
		options?: ClientRESTRequestOptions
	): Promise<void>;
	public async sendInteractionPremiumRequired(
		interactionOrId: BaseInteraction | Snowflake,
		tokenOrOptions?: string | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<void> {
		const interaction = typeof interactionOrId === "string" ? null : interactionOrId;
		const interactionId = interaction ? interaction.id : (interactionOrId as Snowflake);
		const interactionToken = interaction ? interaction.token : (tokenOrOptions as string);
		const options = (interaction ? tokenOrOptions : requestOptions) as
			ClientRESTRequestOptions | undefined;

		await this.api.interactions.sendPremiumRequired(interactionId, interactionToken, options);

		if (interaction) interaction.replied = true;
	}

	/**
	 * Replies to an interaction.
	 *
	 * @param interactionId The ID of the interaction.
	 * @param interactionToken The interaction token.
	 * @param body The response payload and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async replyToInteraction(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateInteractionResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async replyToInteraction(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateInteractionResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async replyToInteraction(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateInteractionResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		if (body.with_response) {
			const response = await this.api.interactions.reply(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			return transformInteractionCallbackResponse(this, response);
		}

		await this.api.interactions.reply(
			interactionId,
			interactionToken,
			{ ...body, with_response: false },
			options
		);
		return null;
	}

	/**
	 * Replies to an interaction.
	 *
	 * @param interaction The interaction to reply to.
	 * @param body The response payload and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async createInteractionReply(
		interaction: BaseInteraction,
		body: CreateInteractionResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async createInteractionReply(
		interaction: BaseInteraction,
		body: CreateInteractionResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async createInteractionReply(
		interaction: BaseInteraction,
		body: CreateInteractionResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		let response: InteractionCallbackResponse | null;

		if (body.with_response) {
			response = await this.replyToInteraction(
				interaction.id,
				interaction.token,
				{ ...body, with_response: true },
				options
			);
		} else {
			response = await this.replyToInteraction(
				interaction.id,
				interaction.token,
				{ ...body, with_response: false },
				options
			);
		}

		interaction.replied = true;
		return response;
	}

	/**
	 * Defers an interaction reply.
	 *
	 * @remarks The ID-and-token overload remains available for low-level callers,
	 * but only the structure overload can update interaction state.
	 * @param interaction The interaction to defer.
	 * @param body Deferral flags and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async deferInteractionReply(
		interaction: BaseInteraction,
		body: CreateInteractionDeferResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async deferInteractionReply(
		interaction: BaseInteraction,
		body?: CreateInteractionDeferResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async deferInteractionReply(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateInteractionDeferResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async deferInteractionReply(
		interactionId: Snowflake,
		interactionToken: string,
		body?: CreateInteractionDeferResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async deferInteractionReply(
		interactionOrId: BaseInteraction | Snowflake,
		tokenOrBody?: string | CreateInteractionDeferResponseOptions,
		bodyOrOptions?: CreateInteractionDeferResponseOptions | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		const interaction = typeof interactionOrId === "string" ? null : interactionOrId;
		const interactionId = interaction ? interaction.id : (interactionOrId as Snowflake);
		const interactionToken = interaction ? interaction.token : (tokenOrBody as string);
		const body = (interaction ? tokenOrBody : bodyOrOptions) as
			CreateInteractionDeferResponseOptions | undefined;
		const options = (interaction ? bodyOrOptions : requestOptions) as
			ClientRESTRequestOptions | undefined;
		let response: InteractionCallbackResponse | null;

		if (body?.with_response) {
			const data = await this.api.interactions.defer(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			response = transformInteractionCallbackResponse(this, data, interaction?.guildId);
		} else {
			await this.api.interactions.defer(
				interactionId,
				interactionToken,
				{ ...body, with_response: false },
				options
			);
			response = null;
		}

		if (interaction) interaction.deferred = true;
		return response;
	}

	/**
	 * Defers an update from a message-component interaction.
	 *
	 * @param interactionId The ID of the interaction.
	 * @param interactionToken The interaction token.
	 * @param body Whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async deferInteractionMessageUpdate(
		interactionId: Snowflake,
		interactionToken: string,
		body: RESTPostAPIInteractionCallbackQuery & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async deferInteractionMessageUpdate(
		interactionId: Snowflake,
		interactionToken: string,
		body?: RESTPostAPIInteractionCallbackQuery & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async deferInteractionMessageUpdate(
		interactionId: Snowflake,
		interactionToken: string,
		body: RESTPostAPIInteractionCallbackQuery = {},
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		if (body.with_response) {
			const response = await this.api.interactions.deferMessageUpdate(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			return transformInteractionCallbackResponse(this, response);
		}

		await this.api.interactions.deferMessageUpdate(
			interactionId,
			interactionToken,
			{ ...body, with_response: false },
			options
		);
		return null;
	}

	/**
	 * Defers an update from a message-component interaction.
	 *
	 * @param interaction The component interaction to defer.
	 * @param body Whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async deferInteractionUpdate(
		interaction: BaseInteraction,
		body: RESTPostAPIInteractionCallbackQuery & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async deferInteractionUpdate(
		interaction: BaseInteraction,
		body?: RESTPostAPIInteractionCallbackQuery & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async deferInteractionUpdate(
		interaction: BaseInteraction,
		body: RESTPostAPIInteractionCallbackQuery = {},
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		let response: InteractionCallbackResponse | null;

		if (body.with_response) {
			response = await this.deferInteractionMessageUpdate(
				interaction.id,
				interaction.token,
				{ ...body, with_response: true },
				options
			);
		} else {
			response = await this.deferInteractionMessageUpdate(
				interaction.id,
				interaction.token,
				{ ...body, with_response: false },
				options
			);
		}

		interaction.deferred = true;
		return response;
	}

	/**
	 * Updates the message associated with a component interaction.
	 *
	 * @param interaction The component interaction whose message should be updated.
	 * @param body The message update and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async updateInteractionMessage(
		interaction: BaseInteraction,
		body: CreateInteractionUpdateMessageResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async updateInteractionMessage(
		interaction: BaseInteraction,
		body: CreateInteractionUpdateMessageResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async updateInteractionMessage(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateInteractionUpdateMessageResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async updateInteractionMessage(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateInteractionUpdateMessageResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async updateInteractionMessage(
		interactionOrId: BaseInteraction | Snowflake,
		tokenOrBody: string | CreateInteractionUpdateMessageResponseOptions,
		bodyOrOptions?: CreateInteractionUpdateMessageResponseOptions | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		const interaction = typeof interactionOrId === "string" ? null : interactionOrId;
		const interactionId = interaction ? interaction.id : (interactionOrId as Snowflake);
		const interactionToken = interaction ? interaction.token : (tokenOrBody as string);
		const body = (
			interaction ? tokenOrBody : bodyOrOptions
		) as CreateInteractionUpdateMessageResponseOptions;
		const options = (interaction ? bodyOrOptions : requestOptions) as
			ClientRESTRequestOptions | undefined;
		let response: InteractionCallbackResponse | null;

		if (body.with_response) {
			const data = await this.api.interactions.updateMessage(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			response = transformInteractionCallbackResponse(this, data, interaction?.guildId);
		} else {
			await this.api.interactions.updateMessage(
				interactionId,
				interactionToken,
				{ ...body, with_response: false },
				options
			);
			response = null;
		}

		if (interaction) interaction.replied = true;
		return response;
	}

	/**
	 * Responds to an application-command autocomplete interaction.
	 *
	 * @param interactionId The ID of the interaction.
	 * @param interactionToken The interaction token.
	 * @param body The choices and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async respondToAutocomplete(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateAutocompleteResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async respondToAutocomplete(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateAutocompleteResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async respondToAutocomplete(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateAutocompleteResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		if (body.with_response) {
			const response = await this.api.interactions.createAutocompleteResponse(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			return transformInteractionCallbackResponse(this, response);
		}

		await this.api.interactions.createAutocompleteResponse(
			interactionId,
			interactionToken,
			{ ...body, with_response: false },
			options
		);
		return null;
	}

	/**
	 * Responds to an application-command autocomplete interaction.
	 *
	 * @param interaction The autocomplete interaction to respond to.
	 * @param body The choices and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async createAutocompleteResponse(
		interaction: BaseInteraction,
		body: CreateAutocompleteResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async createAutocompleteResponse(
		interaction: BaseInteraction,
		body: CreateAutocompleteResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async createAutocompleteResponse(
		interaction: BaseInteraction,
		body: CreateAutocompleteResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		let response: InteractionCallbackResponse | null;

		if (body.with_response) {
			response = await this.respondToAutocomplete(
				interaction.id,
				interaction.token,
				{ ...body, with_response: true },
				options
			);
		} else {
			response = await this.respondToAutocomplete(
				interaction.id,
				interaction.token,
				{ ...body, with_response: false },
				options
			);
		}

		interaction.replied = true;
		return response;
	}

	/**
	 * Responds to an interaction with a modal.
	 *
	 * @param interactionId The ID of the interaction.
	 * @param interactionToken The interaction token.
	 * @param body The modal and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async createInteractionModal(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateModalResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async createInteractionModal(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateModalResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async createInteractionModal(
		interactionId: Snowflake,
		interactionToken: string,
		body: CreateModalResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		if (body.with_response) {
			const response = await this.api.interactions.createModal(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			return transformInteractionCallbackResponse(this, response);
		}

		await this.api.interactions.createModal(
			interactionId,
			interactionToken,
			{ ...body, with_response: false },
			options
		);
		return null;
	}

	/**
	 * Responds to an interaction with a modal.
	 *
	 * @param interaction The interaction to respond to with a modal.
	 * @param body The modal and whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async createModal(
		interaction: BaseInteraction,
		body: CreateModalResponseOptions & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async createModal(
		interaction: BaseInteraction,
		body: CreateModalResponseOptions & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async createModal(
		interaction: BaseInteraction,
		body: CreateModalResponseOptions,
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		let response: InteractionCallbackResponse | null;

		if (body.with_response) {
			response = await this.createInteractionModal(
				interaction.id,
				interaction.token,
				{ ...body, with_response: true },
				options
			);
		} else {
			response = await this.createInteractionModal(
				interaction.id,
				interaction.token,
				{ ...body, with_response: false },
				options
			);
		}

		interaction.replied = true;
		return response;
	}

	/**
	 * Launches an embedded activity from an interaction.
	 *
	 * @param interaction The interaction from which to launch the activity.
	 * @param body Whether Discord should return the callback resource.
	 * @param options Options for cancelling the REST request.
	 * @returns A callback structure when `with_response` is true; otherwise null.
	 */
	public async launchInteractionActivity(
		interaction: BaseInteraction,
		body: RESTPostAPIInteractionCallbackQuery & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async launchInteractionActivity(
		interaction: BaseInteraction,
		body?: RESTPostAPIInteractionCallbackQuery & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async launchInteractionActivity(
		interactionId: Snowflake,
		interactionToken: string,
		body: RESTPostAPIInteractionCallbackQuery & { with_response: true },
		options?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse>;
	public async launchInteractionActivity(
		interactionId: Snowflake,
		interactionToken: string,
		body?: RESTPostAPIInteractionCallbackQuery & { with_response?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async launchInteractionActivity(
		interactionOrId: BaseInteraction | Snowflake,
		tokenOrBody?: string | RESTPostAPIInteractionCallbackQuery,
		bodyOrOptions?: RESTPostAPIInteractionCallbackQuery | ClientRESTRequestOptions,
		requestOptions?: ClientRESTRequestOptions
	): Promise<InteractionCallbackResponse | null> {
		const interaction = typeof interactionOrId === "string" ? null : interactionOrId;
		const interactionId = interaction ? interaction.id : (interactionOrId as Snowflake);
		const interactionToken = interaction ? interaction.token : (tokenOrBody as string);
		const body = (interaction ? tokenOrBody : bodyOrOptions) as
			RESTPostAPIInteractionCallbackQuery | undefined;
		const options = (interaction ? bodyOrOptions : requestOptions) as
			ClientRESTRequestOptions | undefined;
		let response: InteractionCallbackResponse | null;

		if (body?.with_response) {
			const data = await this.api.interactions.launchActivity(
				interactionId,
				interactionToken,
				{ ...body, with_response: true },
				options
			);
			response = transformInteractionCallbackResponse(this, data, interaction?.guildId);
		} else {
			await this.api.interactions.launchActivity(
				interactionId,
				interactionToken,
				{ ...body, with_response: false },
				options
			);
			response = null;
		}

		if (interaction) interaction.replied = true;
		return response;
	}

	//#endregion Interaction Methods

	//#region Guild Methods

	/**
	 * Fetches a preview of a public guild without requiring membership.
	 *
	 * @param guildId The ID of the guild whose preview should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched guild preview.
	 */
	public async fetchGuildPreview(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<GuildPreview> {
		const preview = await this.api.guilds.getPreview(guildId, options);
		return transformGuildPreview(this, preview);
	}

	/**
	 * Creates a guild and inserts it into the guild cache.
	 *
	 * @deprecated Discord no longer permits applications to use guild ownership endpoints.
	 * @param body The initial guild configuration.
	 * @param options Options for cancelling the REST request.
	 * @returns The created guild.
	 */
	public async createGuild(
		body: RESTPostAPIGuildsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Guild> {
		const guild = await this.api.guilds.create(body, options);
		return this._upsertGuild(guild);
	}

	/**
	 * Edits a guild and updates its cached representation.
	 *
	 * @param guildId The ID of the guild to edit.
	 * @param body The guild fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated guild.
	 */
	public async editGuild(
		guildId: Snowflake,
		body: RESTPatchAPIGuildJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Guild> {
		const guild = await this.api.guilds.edit(guildId, body, options);
		return this._upsertGuild(guild);
	}

	/**
	 * Deletes a guild and clears all of its cached entities.
	 *
	 * @deprecated Discord no longer permits applications to use guild ownership endpoints.
	 * @param guildId The ID of the guild to delete.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached guild before deletion, or null when it was not cached.
	 */
	public async deleteGuild(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Guild | null> {
		await this.api.guilds.delete(guildId, options);
		const guild = this.state.guilds.peek(guildId) ?? null;
		this.state.evictGuild(guildId);
		return guild;
	}

	/**
	 * Adds a user to a guild using an OAuth2 access token.
	 *
	 * @param guildId The ID of the guild to which the user should be added.
	 * @param userId The ID of the user to add.
	 * @param body The user's access token and initial member fields.
	 * @param options Options for cancelling the REST request.
	 * @returns The created or cached member, or null if Discord returned no member and none was cached.
	 */
	public async addGuildMember(
		guildId: Snowflake,
		userId: Snowflake,
		body: RESTPutAPIGuildMemberJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<Member | null> {
		const member = await this.api.guilds.addMember(guildId, userId, body, options);

		return member
			? this._upsertMember(guildId, member)
			: (this.state.members.get(memberKey(guildId, userId)) ?? null);
	}

	/**
	 * Fetches every channel in a guild and inserts or updates them in the channel cache.
	 *
	 * @param guildId The ID of the guild whose channels should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched channels, mapped by channel ID.
	 */
	public async fetchGuildChannels(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Channel>> {
		const channels = await this.api.guilds.getChannels(guildId, options);
		const collection = new Map<Snowflake, Channel>();

		for (const data of channels) {
			const channel = this._upsertChannel(resolveAPIGuildChannelPayload(data, guildId));
			collection.set(channel.id, channel);
		}

		return collection;
	}

	/**
	 * Creates a channel in a guild and inserts it into the channel cache.
	 *
	 * @param guildId The ID of the guild in which to create the channel.
	 * @param body The channel configuration.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created channel.
	 */
	public async createGuildChannel(
		guildId: Snowflake,
		body: RESTPostAPIGuildChannelJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Channel> {
		const data = await this.api.guilds.createChannel(guildId, body, options);
		return this._upsertChannel(resolveAPIChannelPayload(data, guildId));
	}

	/**
	 * Updates channel positions in a guild.
	 *
	 * @param guildId The ID of the guild whose channels should be repositioned.
	 * @param body The channel position updates.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns Cached channels affected by the request, mapped by channel ID.
	 */
	public async setGuildChannelPositions(
		guildId: Snowflake,
		body: RESTPatchAPIGuildChannelPositionsJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Map<Snowflake, Channel>> {
		await this.api.guilds.setChannelPositions(guildId, body, options);
		const collection = new Map<Snowflake, Channel>();

		for (const update of body) {
			const channel = this._patchChannel(update.id, {
				position: update.position ?? undefined,
				parent_id: update.parent_id
			});
			if (channel) collection.set(channel.id, channel);
		}

		return collection;
	}

	/**
	 * Fetches active threads in a guild and inserts them into the channel cache.
	 *
	 * @param guildId The ID of the guild whose active threads should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns Active thread channels and their membership records.
	 */
	public async fetchActiveGuildThreads(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ClientActiveThreadList> {
		const data = await this.api.guilds.getActiveThreads(guildId, options);
		const threads = new Map<Snowflake, ThreadChannel>();

		for (const rawThread of data.threads) {
			const channel = this._upsertChannel(resolveAPIChannelPayload(rawThread, guildId));

			if (!channel.isThread())
				throw new Error(`Discord returned non-thread channel ${channel.id}.`);

			threads.set(channel.id, channel);
		}

		return {
			threads,
			members: data.members.map(member => transformThreadMember(member, this, guildId))
		};
	}

	/**
	 * Fetches a ban from a guild.
	 *
	 * @param guildId The ID of the guild whose ban should be fetched.
	 * @param userId The ID of the banned user.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched ban.
	 */
	public async fetchGuildBan(
		guildId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Ban> {
		const ban = await this.api.guilds.getMemberBan(guildId, userId, options);
		return transformBan(this, ban);
	}

	/**
	 * Fetches bans from a guild.
	 *
	 * @param guildId The ID of the guild whose bans should be fetched.
	 * @param query Pagination options controlling the user range and limit.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched bans, mapped by user ID.
	 */
	public async fetchGuildBans(
		guildId: Snowflake,
		query?: RESTGetAPIGuildBansQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Ban>> {
		const bans = await this.api.guilds.getMemberBans(guildId, query, options);
		const collection = new Map<Snowflake, Ban>();

		for (const ban of bans) collection.set(ban.user.id, transformBan(this, ban));

		return collection;
	}

	/**
	 * Bans a user from a guild and removes their cached member.
	 *
	 * @param guildId The ID of the guild from which to ban the user.
	 * @param userId The ID of the user to ban.
	 * @param body Options controlling message deletion for the ban.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The removed cached member, or null when the member was not cached.
	 */
	public async banGuildMember(
		guildId: Snowflake,
		userId: Snowflake,
		body?: RESTPutAPIGuildBanJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Member | null> {
		await this.api.guilds.banUser(guildId, userId, body, options);
		const member = this.state.members.peek(memberKey(guildId, userId)) ?? null;
		this.state.members.delete(memberKey(guildId, userId));
		return member;
	}

	/**
	 * Removes a user's ban from a guild.
	 *
	 * @param guildId The ID of the guild from which to remove the ban.
	 * @param userId The ID of the user to unban.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the ban has been removed.
	 */
	public async unbanGuildMember(
		guildId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.unbanUser(guildId, userId, options);
	}

	/**
	 * Bans multiple users from a guild.
	 *
	 * @param guildId The ID of the guild from which to ban the users.
	 * @param body The user IDs and message-deletion options for the bulk ban.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns IDs of users that were and were not successfully banned.
	 */
	public async bulkBanGuildMembers(
		guildId: Snowflake,
		body: RESTPostAPIGuildBulkBanJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<ClientBulkBanResult> {
		const result = await this.api.guilds.bulkBanUsers(guildId, body, options);

		for (const userId of result.banned_users) {
			this.state.members.delete(memberKey(guildId, userId));
		}

		return {
			bannedUserIds: result.banned_users,
			failedUserIds: result.failed_users
		};
	}

	/**
	 * Fetches every role in a guild and inserts or updates them in the role cache.
	 *
	 * @param guildId The ID of the guild whose roles should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched roles, mapped by role ID.
	 */
	public async fetchGuildRoles(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Role>> {
		const roles = await this.api.guilds.getRoles(guildId, options);
		const collection = new Map<Snowflake, Role>();

		for (const data of roles) {
			const role = this._upsertRole(data, guildId);
			collection.set(role.id, role);
		}

		return collection;
	}

	/**
	 * Resolves a role from retained state or fetches and retains it.
	 *
	 * @param guildId The ID of the guild that owns the role.
	 * @param roleId The ID of the role to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched role.
	 */
	public async fetchGuildRole(
		guildId: Snowflake,
		roleId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<Role> {
		const retained = options?.force ? undefined : this.state.roles.get(roleId);
		if (retained?.guildId === guildId) return retained;

		const role = await this.api.guilds.getRole(
			guildId,
			roleId,
			resolveRESTFetchOptions(options)
		);
		return this._upsertRole(role, guildId);
	}

	/**
	 * Fetches a role's combined guild permissions, including @everyone, from Discord.
	 *
	 * @remarks
	 * Always requests Discord without reading or modifying retained state.
	 * Other roles and member-specific restrictions are not included.
	 * @param guildId The ID of the guild in which to resolve permissions.
	 * @param roleId The ID of the role whose permissions should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The computed permissions returned by Discord.
	 */
	public async fetchGuildRolePermissions(
		guildId: Snowflake,
		roleId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<PermissionsBitField> {
		const data = (await this.rest.get(
			`/guilds/${guildId}/permissions/role/${roleId}`,
			options
		)) as APIPermissionsResponse;

		return new PermissionsBitField(BigInt(data.permissions));
	}

	/**
	 * Creates a role and inserts it into the role cache.
	 *
	 * @param guildId The ID of the guild in which to create the role.
	 * @param body The role configuration.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created role.
	 */
	public async createGuildRole(
		guildId: Snowflake,
		body: RESTPostAPIGuildRoleJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Role> {
		const role = await this.api.guilds.createRole(guildId, body, options);
		return this._upsertRole(role, guildId);
	}

	/**
	 * Updates role positions and refreshes the returned roles in the role cache.
	 *
	 * @param guildId The ID of the guild whose roles should be repositioned.
	 * @param body The role position updates.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated roles, mapped by role ID.
	 */
	public async setGuildRolePositions(
		guildId: Snowflake,
		body: RESTPatchAPIGuildRolePositionsJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Map<Snowflake, Role>> {
		const roles = await this.api.guilds.setRolePositions(guildId, body, options);
		const collection = new Map<Snowflake, Role>();

		for (const data of roles) {
			const role = this._upsertRole(data, guildId);
			collection.set(role.id, role);
		}

		return collection;
	}

	/**
	 * Edits a role and updates its cached representation.
	 *
	 * @param guildId The ID of the guild that owns the role.
	 * @param roleId The ID of the role to edit.
	 * @param body The role fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated role.
	 */
	public async editGuildRole(
		guildId: Snowflake,
		roleId: Snowflake,
		body: RESTPatchAPIGuildRoleJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Role> {
		const role = await this.api.guilds.editRole(guildId, roleId, body, options);

		return this._upsertRole(role, guildId);
	}

	/**
	 * Deletes a role and removes it from the role cache.
	 *
	 * @param guildId The ID of the guild that owns the role.
	 * @param roleId The ID of the role to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The removed cached role, or null when the role was not cached.
	 */
	public async deleteGuildRole(
		guildId: Snowflake,
		roleId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<Role | null> {
		await this.api.guilds.deleteRole(guildId, roleId, options);
		const role = this.state.roles.peek(roleId) ?? null;
		this.state.deleteRole(guildId, roleId);
		return role;
	}

	/**
	 * Changes a guild's required multi-factor authentication level.
	 *
	 * @deprecated Discord no longer permits applications to use guild ownership endpoints.
	 * @param guildId The ID of the guild whose MFA level should be changed.
	 * @param level The MFA level to require for moderation actions.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The MFA level accepted by Discord.
	 */
	public async editGuildMFALevel(
		guildId: Snowflake,
		level: GuildMFALevel,
		options?: ClientRESTAuditLogOptions
	): Promise<GuildMFALevel> {
		const result = await this.api.guilds.editMFALevel(guildId, level, options);

		return result.level;
	}

	/**
	 * Fetches the number of members eligible for pruning.
	 *
	 * @param guildId The ID of the guild to inspect.
	 * @param query Options controlling inactivity age and included roles.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The number of members eligible for pruning.
	 */
	public async fetchGuildPruneCount(
		guildId: Snowflake,
		query?: RESTGetAPIGuildPruneCountQuery,
		options?: ClientRESTRequestOptions
	): Promise<number> {
		const result = await this.api.guilds.getPruneCount(guildId, query, options);

		return result.pruned;
	}

	/**
	 * Prunes inactive members from a guild.
	 *
	 * @param guildId The ID of the guild to prune.
	 * @param body Options controlling inactivity age, roles, and count calculation.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The number of members pruned, or null when count computation was disabled.
	 */
	public async beginGuildPrune(
		guildId: Snowflake,
		body?: RESTPostAPIGuildPruneJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<number | null> {
		const result = await this.api.guilds.beginPrune(guildId, body, options);
		return result.pruned ?? null;
	}

	/**
	 * Fetches the voice regions available to a guild.
	 *
	 * @param guildId The ID of the guild whose regions should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The available voice regions.
	 */
	public async fetchGuildVoiceRegions(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<VoiceRegion[]> {
		const regions = await this.api.guilds.getVoiceRegions(guildId, options);
		return regions.map(region => transformVoiceRegion(region));
	}

	/**
	 * Fetches every invite in a guild.
	 *
	 * @param guildId The ID of the guild whose invites should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched invites, mapped by invite code.
	 */
	public async fetchGuildInvites(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<string, Invite>> {
		const invites = await this.api.guilds.getInvites(guildId, options);
		const collection = new Map<string, Invite>();

		for (const invite of invites) collection.set(invite.code, transformInvite(this, invite));

		return collection;
	}

	/**
	 * Fetches every integration in a guild.
	 *
	 * @param guildId The ID of the guild whose integrations should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched integrations, mapped by integration ID.
	 */
	public async fetchGuildIntegrations(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Integration>> {
		const integrations = await this.api.guilds.getIntegrations(guildId, options);
		const collection = new Map<Snowflake, Integration>();

		for (const integration of integrations)
			collection.set(integration.id, transformIntegration(this, integration));

		return collection;
	}

	/**
	 * Deletes an integration from a guild.
	 *
	 * @param guildId The ID of the guild that owns the integration.
	 * @param integrationId The ID of the integration to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the integration has been deleted.
	 */
	public async deleteGuildIntegration(
		guildId: Snowflake,
		integrationId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.deleteIntegration(guildId, integrationId, options);
	}

	/**
	 * Fetches a guild's widget settings.
	 *
	 * @param guildId The ID of the guild whose widget settings should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The guild's widget settings.
	 */
	public async fetchGuildWidgetSettings(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<GuildWidgetSettings> {
		const settings = await this.api.guilds.getWidgetSettings(guildId, options);
		return transformGuildWidgetSettings(settings);
	}

	/**
	 * Edits a guild's widget settings.
	 *
	 * @param guildId The ID of the guild whose widget settings should be edited.
	 * @param body The widget settings to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated widget settings.
	 */
	public async editGuildWidgetSettings(
		guildId: Snowflake,
		body: RESTPatchAPIGuildWidgetSettingsJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<GuildWidgetSettings> {
		const settings = await this.api.guilds.editWidgetSettings(guildId, body, options);

		return transformGuildWidgetSettings(settings);
	}

	/**
	 * Fetches a guild's widget data.
	 *
	 * @param guildId The ID of the guild whose widget should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The guild widget.
	 */
	public async fetchGuildWidget(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<GuildWidget> {
		const widget = await this.api.guilds.getWidget(guildId, options);
		return transformGuildWidget(widget);
	}

	/**
	 * Fetches a guild's vanity invite metadata.
	 *
	 * @param guildId The ID of the guild whose vanity invite should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The guild's vanity invite metadata.
	 */
	public async fetchGuildVanityURL(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<GuildVanityURL> {
		const vanity = await this.api.guilds.getVanityURL(guildId, options);
		return transformGuildVanityURL(vanity);
	}

	/**
	 * Fetches a rendered guild widget image.
	 *
	 * @param guildId The ID of the guild whose widget image should be fetched.
	 * @param style The visual style of the widget image.
	 * @param options Options for cancelling the REST request.
	 * @returns The widget image bytes.
	 */
	public async fetchGuildWidgetImage(
		guildId: Snowflake,
		style?: GuildWidgetStyle,
		options?: ClientRESTRequestOptions
	): Promise<ArrayBuffer> {
		return this.api.guilds.getWidgetImage(guildId, style, options);
	}

	/**
	 * Fetches a guild's welcome screen.
	 *
	 * @param guildId The ID of the guild whose welcome screen should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The guild's welcome screen.
	 */
	public async fetchGuildWelcomeScreen(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<WelcomeScreen> {
		const welcomeScreen = await this.api.guilds.getWelcomeScreen(guildId, options);

		return transformWelcomeScreen(this, welcomeScreen);
	}

	/**
	 * Edits a guild's welcome screen.
	 *
	 * @param guildId The ID of the guild whose welcome screen should be edited.
	 * @param body The welcome screen fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated welcome screen.
	 */
	public async editGuildWelcomeScreen(
		guildId: Snowflake,
		body?: RESTPatchAPIGuildWelcomeScreenJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<WelcomeScreen> {
		const welcomeScreen = await this.api.guilds.editWelcomeScreen(guildId, body, options);

		return transformWelcomeScreen(this, welcomeScreen);
	}

	/**
	 * Edits a user's voice state through the deprecated guild endpoint.
	 *
	 * @deprecated Use {@link editUserVoiceState} instead.
	 * @param guildId The ID of the guild containing the voice state.
	 * @param userId The ID of the user whose state should be edited.
	 * @param body The channel or suppression fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The cached voice state, or null when it was not cached.
	 */
	public async editGuildUserVoiceState(
		guildId: Snowflake,
		userId: Snowflake,
		body: RESTPatchAPIGuildVoiceStateUserJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<VoiceState | null> {
		await this.api.guilds.editUserVoiceState(guildId, userId, body, options);

		return this.state.voiceStates.get(memberKey(guildId, userId)) ?? null;
	}

	/**
	 * Edits the current user's voice state through the deprecated guild endpoint.
	 *
	 * @deprecated Use {@link editCurrentUserVoiceState} instead.
	 * @param guildId The ID of the guild containing the voice state.
	 * @param body The channel or request-to-speak fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached voice state, or null when it was not cached.
	 */
	public async setCurrentGuildVoiceState(
		guildId: Snowflake,
		body?: RESTPatchAPIGuildVoiceStateCurrentMemberJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<VoiceState | null> {
		await this.api.guilds.setVoiceState(guildId, body, options);
		return this.state.voiceStates.get(memberKey(guildId, this.user.id)) ?? null;
	}

	/**
	 * Fetches every custom emoji in a guild.
	 *
	 * @param guildId The ID of the guild whose emojis should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched emojis with IDs, mapped by emoji ID.
	 */
	public async fetchGuildEmojis(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Emoji>> {
		const emojis = await this.api.guilds.getEmojis(guildId, options);
		const collection = new Map<Snowflake, Emoji>();

		for (const emoji of emojis) {
			if (emoji.id) collection.set(emoji.id, transformEmoji(this, emoji));
		}

		return collection;
	}

	/**
	 * Fetches a custom emoji from a guild.
	 *
	 * @param guildId The ID of the guild that owns the emoji.
	 * @param emojiId The ID of the emoji to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched emoji.
	 */
	public async fetchGuildEmoji(
		guildId: Snowflake,
		emojiId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Emoji> {
		const emoji = await this.api.guilds.getEmoji(guildId, emojiId, options);
		return transformEmoji(this, emoji);
	}

	/**
	 * Creates a custom emoji in a guild.
	 *
	 * @param guildId The ID of the guild in which to create the emoji.
	 * @param body The emoji image, name, and allowed roles.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created emoji.
	 */
	public async createGuildEmoji(
		guildId: Snowflake,
		body: RESTPostAPIGuildEmojiJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Emoji> {
		const emoji = await this.api.guilds.createEmoji(guildId, body, options);
		return transformEmoji(this, emoji);
	}

	/**
	 * Edits a custom emoji in a guild.
	 *
	 * @param guildId The ID of the guild that owns the emoji.
	 * @param emojiId The ID of the emoji to edit.
	 * @param body The emoji fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated emoji.
	 */
	public async editGuildEmoji(
		guildId: Snowflake,
		emojiId: Snowflake,
		body: RESTPatchAPIGuildEmojiJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Emoji> {
		const emoji = await this.api.guilds.editEmoji(guildId, emojiId, body, options);

		return transformEmoji(this, emoji);
	}

	/**
	 * Deletes a custom emoji from a guild.
	 *
	 * @param guildId The ID of the guild that owns the emoji.
	 * @param emojiId The ID of the emoji to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the emoji has been deleted.
	 */
	public async deleteGuildEmoji(
		guildId: Snowflake,
		emojiId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.deleteEmoji(guildId, emojiId, options);
	}

	/**
	 * Fetches scheduled events in a guild.
	 *
	 * @param guildId The ID of the guild whose events should be fetched.
	 * @param query Options controlling whether user counts are included.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched events, mapped by event ID.
	 */
	public async fetchGuildScheduledEvents(
		guildId: Snowflake,
		query?: RESTGetAPIGuildScheduledEventsQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, GuildScheduledEvent>> {
		const events = await this.api.guilds.getScheduledEvents(guildId, query, options);
		const collection = new Map<Snowflake, GuildScheduledEvent>();

		for (const event of events)
			collection.set(event.id, transformGuildScheduledEvent(this, event));

		return collection;
	}

	/**
	 * Creates a scheduled event in a guild.
	 *
	 * @param guildId The ID of the guild in which to create the event.
	 * @param body The scheduled event configuration.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created scheduled event.
	 */
	public async createGuildScheduledEvent(
		guildId: Snowflake,
		body: RESTPostAPIGuildScheduledEventJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<GuildScheduledEvent> {
		const event = await this.api.guilds.createScheduledEvent(guildId, body, options);

		return transformGuildScheduledEvent(this, event);
	}

	/**
	 * Fetches a scheduled event from a guild.
	 *
	 * @param guildId The ID of the guild that owns the event.
	 * @param eventId The ID of the scheduled event to fetch.
	 * @param query Options controlling whether the user count is included.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched scheduled event.
	 */
	public async fetchGuildScheduledEvent(
		guildId: Snowflake,
		eventId: Snowflake,
		query?: RESTGetAPIGuildScheduledEventQuery,
		options?: ClientRESTRequestOptions
	): Promise<GuildScheduledEvent> {
		const event = await this.api.guilds.getScheduledEvent(guildId, eventId, query, options);

		return transformGuildScheduledEvent(this, event);
	}

	/**
	 * Edits a scheduled event in a guild.
	 *
	 * @param guildId The ID of the guild that owns the event.
	 * @param eventId The ID of the scheduled event to edit.
	 * @param body The event fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated scheduled event.
	 */
	public async editGuildScheduledEvent(
		guildId: Snowflake,
		eventId: Snowflake,
		body: RESTPatchAPIGuildScheduledEventJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<GuildScheduledEvent> {
		const event = await this.api.guilds.editScheduledEvent(guildId, eventId, body, options);

		return transformGuildScheduledEvent(this, event);
	}

	/**
	 * Deletes a scheduled event from a guild.
	 *
	 * @param guildId The ID of the guild that owns the event.
	 * @param eventId The ID of the scheduled event to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the event has been deleted.
	 */
	public async deleteGuildScheduledEvent(
		guildId: Snowflake,
		eventId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.deleteScheduledEvent(guildId, eventId, options);
	}

	/**
	 * Fetches users interested in a scheduled event.
	 *
	 * @param guildId The ID of the guild that owns the event.
	 * @param eventId The ID of the scheduled event.
	 * @param query Pagination options and whether guild member data should be included.
	 * @param options Options for cancelling the REST request.
	 * @returns The interested users and optional member data.
	 */
	public async fetchGuildScheduledEventUsers(
		guildId: Snowflake,
		eventId: Snowflake,
		query?: RESTGetAPIGuildScheduledEventUsersQuery,
		options?: ClientRESTRequestOptions
	): Promise<GuildScheduledEventUser[]> {
		const users = await this.api.guilds.getScheduledEventUsers(
			guildId,
			eventId,
			query,
			options
		);

		return users.map(user => transformGuildScheduledEventUser(this, user, guildId));
	}

	/**
	 * Fetches every template owned by a guild.
	 *
	 * @param guildId The ID of the guild whose templates should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched templates, mapped by template code.
	 */
	public async fetchGuildTemplates(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<string, GuildTemplate>> {
		const templates = await this.api.guilds.getTemplates(guildId, options);
		const collection = new Map<string, GuildTemplate>();

		for (const template of templates)
			collection.set(template.code, transformGuildTemplate(this, template));

		return collection;
	}

	/**
	 * Fetches a guild template by code.
	 *
	 * @param templateCode The unique template code.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched template.
	 */
	public async fetchGuildTemplate(
		templateCode: string,
		options?: ClientRESTRequestOptions
	): Promise<GuildTemplate> {
		const template = await this.api.guilds.getTemplate(templateCode, options);
		return transformGuildTemplate(this, template);
	}

	/**
	 * Creates a template from a guild.
	 *
	 * @param guildId The ID of the guild from which to create the template.
	 * @param body The template name and optional description.
	 * @param options Options for cancelling the REST request.
	 * @returns The created template.
	 */
	public async createGuildTemplate(
		guildId: Snowflake,
		body: RESTPostAPIGuildTemplatesJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<GuildTemplate> {
		const template = await this.api.guilds.createTemplate(guildId, body, options);

		return transformGuildTemplate(this, template);
	}

	/**
	 * Synchronizes a template with the guild's current state.
	 *
	 * @param guildId The ID of the guild that owns the template.
	 * @param templateCode The unique template code.
	 * @param options Options for cancelling the REST request.
	 * @returns The synchronized template.
	 */
	public async syncGuildTemplate(
		guildId: Snowflake,
		templateCode: string,
		options?: ClientRESTRequestOptions
	): Promise<GuildTemplate> {
		const template = await this.api.guilds.syncTemplate(guildId, templateCode, options);

		return transformGuildTemplate(this, template);
	}

	/**
	 * Edits a guild template.
	 *
	 * @param guildId The ID of the guild that owns the template.
	 * @param templateCode The unique template code.
	 * @param body The template fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated template.
	 */
	public async editGuildTemplate(
		guildId: Snowflake,
		templateCode: string,
		body: RESTPatchAPIGuildTemplateJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<GuildTemplate> {
		const template = await this.api.guilds.editTemplate(guildId, templateCode, body, options);

		return transformGuildTemplate(this, template);
	}

	/**
	 * Deletes a guild template.
	 *
	 * @param guildId The ID of the guild that owns the template.
	 * @param templateCode The unique template code.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the template has been deleted.
	 */
	public async deleteGuildTemplate(
		guildId: Snowflake,
		templateCode: string,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.guilds.deleteTemplate(guildId, templateCode, options);
	}

	/**
	 * Fetches every sticker owned by a guild.
	 *
	 * @param guildId The ID of the guild whose stickers should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched stickers, mapped by sticker ID.
	 */
	public async fetchGuildStickers(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Sticker>> {
		const stickers = await this.api.guilds.getStickers(guildId, options);
		const collection = new Map<Snowflake, Sticker>();

		for (const sticker of stickers)
			collection.set(sticker.id, transformSticker(this, sticker));

		return collection;
	}

	/**
	 * Fetches a sticker owned by a guild.
	 *
	 * @param guildId The ID of the guild that owns the sticker.
	 * @param stickerId The ID of the sticker to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched sticker.
	 */
	public async fetchGuildSticker(
		guildId: Snowflake,
		stickerId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Sticker> {
		const sticker = await this.api.guilds.getSticker(guildId, stickerId, options);

		return transformSticker(this, sticker);
	}

	/**
	 * Creates a sticker in a guild.
	 *
	 * @param guildId The ID of the guild in which to create the sticker.
	 * @param body The sticker file and metadata.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created sticker.
	 */
	public async createGuildSticker(
		guildId: Snowflake,
		body: CreateStickerOptions,
		options?: ClientRESTAuditLogOptions
	): Promise<Sticker> {
		const sticker = await this.api.guilds.createSticker(guildId, body, options);
		return transformSticker(this, sticker);
	}

	/**
	 * Edits a sticker in a guild.
	 *
	 * @param guildId The ID of the guild that owns the sticker.
	 * @param stickerId The ID of the sticker to edit.
	 * @param body The sticker metadata to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated sticker.
	 */
	public async editGuildSticker(
		guildId: Snowflake,
		stickerId: Snowflake,
		body: RESTPatchAPIGuildStickerJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Sticker> {
		const sticker = await this.api.guilds.editSticker(guildId, stickerId, body, options);

		return transformSticker(this, sticker);
	}

	/**
	 * Deletes a sticker from a guild.
	 *
	 * @param guildId The ID of the guild that owns the sticker.
	 * @param stickerId The ID of the sticker to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the sticker has been deleted.
	 */
	public async deleteGuildSticker(
		guildId: Snowflake,
		stickerId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.deleteSticker(guildId, stickerId, options);
	}

	/**
	 * Fetches a guild's audit log.
	 *
	 * @param guildId The ID of the guild whose audit log should be fetched.
	 * @param query Filters and pagination options for audit-log entries.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched audit log and its referenced entities.
	 */
	public async fetchGuildAuditLog(
		guildId: Snowflake,
		query?: RESTGetAPIAuditLogQuery,
		options?: ClientRESTRequestOptions
	): Promise<AuditLog> {
		const auditLog = transformAuditLog(
			this,
			await this.api.guilds.getAuditLogs(guildId, query, options),
			guildId
		);

		for (const entry of auditLog.entries) this.state.auditLogEntries.set(entry.id, entry);

		return auditLog;
	}

	/**
	 * Resolves who deleted a message from the guild's message-delete audit-log entries.
	 *
	 * @param options The deleted message's location, author, and deletion time.
	 * @returns The deleter's ID; the author's ID when no moderator entry explains the deletion,
	 * which includes self-deletions and deletions by Discord; or null when the audit log could
	 * not be read or the deletion is ambiguous.
	 * @remarks Waits until 1.5 seconds after the deletion so its audit-log entry can arrive, and
	 * falls back to one REST fetch shared by concurrent resolutions in the guild.
	 */
	public async resolveMessageDeleter(
		options: ResolveMessageDeleterOptions
	): Promise<Snowflake | null> {
		return this._messageDeleteResolver.resolve(options);
	}

	/**
	 * Fetches every auto-moderation rule in a guild.
	 *
	 * @param guildId The ID of the guild whose rules should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched rules, mapped by rule ID.
	 */
	public async fetchAutoModerationRules(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, AutoModerationRule>> {
		const rules = await this.api.guilds.getAutoModerationRules(guildId, options);
		const collection = new Map<Snowflake, AutoModerationRule>();

		for (const rule of rules) collection.set(rule.id, transformAutoModerationRule(rule));

		return collection;
	}

	/**
	 * Fetches an auto-moderation rule from a guild.
	 *
	 * @param guildId The ID of the guild that owns the rule.
	 * @param ruleId The ID of the rule to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched rule.
	 */
	public async fetchAutoModerationRule(
		guildId: Snowflake,
		ruleId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<AutoModerationRule> {
		const rule = await this.api.guilds.getAutoModerationRule(guildId, ruleId, options);

		return transformAutoModerationRule(rule);
	}

	/**
	 * Creates an auto-moderation rule in a guild.
	 *
	 * @param guildId The ID of the guild in which to create the rule.
	 * @param body The trigger, actions, and exemptions for the rule.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created rule.
	 */
	public async createAutoModerationRule(
		guildId: Snowflake,
		body: RESTPostAPIAutoModerationRuleJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<AutoModerationRule> {
		const rule = await this.api.guilds.createAutoModerationRule(guildId, body, options);

		return transformAutoModerationRule(rule);
	}

	/**
	 * Edits an auto-moderation rule in a guild.
	 *
	 * @param guildId The ID of the guild that owns the rule.
	 * @param ruleId The ID of the rule to edit.
	 * @param body The rule fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated rule.
	 */
	public async editAutoModerationRule(
		guildId: Snowflake,
		ruleId: Snowflake,
		body: RESTPatchAPIAutoModerationRuleJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<AutoModerationRule> {
		const rule = await this.api.guilds.editAutoModerationRule(guildId, ruleId, body, options);

		return transformAutoModerationRule(rule);
	}

	/**
	 * Deletes an auto-moderation rule from a guild.
	 *
	 * @param guildId The ID of the guild that owns the rule.
	 * @param ruleId The ID of the rule to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the rule has been deleted.
	 */
	public async deleteAutoModerationRule(
		guildId: Snowflake,
		ruleId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.deleteAutoModerationRule(guildId, ruleId, options);
	}

	/**
	 * Searches for members in a guild and inserts or updates them in the member cache.
	 *
	 * @param guildId The ID of the guild to search.
	 * @param query The username prefix and result limit.
	 * @param options Options for cancelling the REST request.
	 * @returns The matching members, mapped by user ID.
	 */
	public async searchGuildMembers(
		guildId: Snowflake,
		query: RESTGetAPIGuildMembersSearchQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Member>> {
		const members = await this.api.guilds.searchForMembers(guildId, query, options);
		const collection = new Map<Snowflake, Member>();

		for (const data of members) {
			const member = this._upsertMember(guildId, data);
			collection.set(member.id, member);
		}

		return collection;
	}

	/**
	 * Searches messages in a guild and normalizes every returned message and thread.
	 *
	 * @param guildId The ID of the guild to search.
	 * @param query The filters, ordering, and pagination for the search.
	 * @param options Options for cancelling the REST request.
	 * @returns Search results, or indexing progress when Discord has not finished indexing.
	 */
	public async searchGuildMessages(
		guildId: Snowflake,
		query: RESTGetAPIGuildMessagesSearchQuery,
		options?: ClientRESTRequestOptions
	): Promise<ClientMessageSearchResult | ClientMessageSearchIndexNotReady> {
		const data = await this.api.guilds.searchForMessages(guildId, query, options);

		if (!("messages" in data)) {
			return {
				message: data.message,
				code: data.code,
				documentsIndexed: data.documents_indexed,
				retryAfter: data.retry_after
			};
		}

		const messages = data.messages.map(group =>
			group.map(message =>
				this._upsertMessage({
					...message,
					guild_id: guildId
				})
			)
		);
		const threads = new Map<Snowflake, ThreadChannel>();

		for (const rawThread of data.threads ?? []) {
			const channel = this._upsertChannel(resolveAPIChannelPayload(rawThread, guildId));

			if (channel.isThread()) threads.set(channel.id, channel);
		}

		return {
			doingDeepHistoricalIndex: data.doing_deep_historical_index,
			documentsIndexed: data.documents_indexed ?? null,
			totalResults: data.total_results,
			messages,
			threads,
			members: (data.members ?? []).map(member =>
				transformThreadMember(member, this, guildId)
			)
		};
	}

	/**
	 * Edits a guild member and updates their cached representation.
	 *
	 * @param guildId The ID of the guild that contains the member.
	 * @param userId The ID of the user to edit.
	 * @param body The member fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated member.
	 */
	public async editGuildMember(
		guildId: Snowflake,
		userId: Snowflake,
		body?: RESTPatchAPIGuildMemberJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Member> {
		const member = await this.api.guilds.editMember(guildId, userId, body, options);

		return this._upsertMember(guildId, member);
	}

	/**
	 * Removes a member from a guild and from the member cache.
	 *
	 * @param guildId The ID of the guild that contains the member.
	 * @param userId The ID of the user to remove.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The removed cached member, or null when the member was not cached.
	 */
	public async removeGuildMember(
		guildId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<Member | null> {
		await this.api.guilds.removeMember(guildId, userId, options);
		const member = this.state.members.peek(memberKey(guildId, userId)) ?? null;
		this.state.members.delete(memberKey(guildId, userId));
		return member;
	}

	/**
	 * Adds a role to a guild member and patches the cached member when available.
	 *
	 * @param guildId The ID of the guild that contains the member.
	 * @param userId The ID of the user receiving the role.
	 * @param roleId The ID of the role to add.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The patched cached member, or null when the member was not cached.
	 */
	public async addGuildMemberRole(
		guildId: Snowflake,
		userId: Snowflake,
		roleId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<Member | null> {
		await this.api.guilds.addRoleToMember(guildId, userId, roleId, options);
		const member = this.state.members.peek(memberKey(guildId, userId));
		if (!member) return null;

		if (!member.roles.includes(roleId))
			this._patchMember(guildId, userId, {
				roles: [...member.roles, roleId]
			});

		return member;
	}

	/**
	 * Removes a role from a guild member and patches the cached member when available.
	 *
	 * @param guildId The ID of the guild that contains the member.
	 * @param userId The ID of the user losing the role.
	 * @param roleId The ID of the role to remove.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The patched cached member, or null when the member was not cached.
	 */
	public async removeGuildMemberRole(
		guildId: Snowflake,
		userId: Snowflake,
		roleId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<Member | null> {
		await this.api.guilds.removeRoleFromMember(guildId, userId, roleId, options);
		const member = this.state.members.peek(memberKey(guildId, userId));
		if (!member) return null;

		this._patchMember(guildId, userId, {
			roles: member.roles.filter(memberRoleId => memberRoleId !== roleId)
		});

		return member;
	}

	/**
	 * Fetches every webhook in a guild.
	 *
	 * @param guildId The ID of the guild whose webhooks should be fetched.
	 * @returns The fetched webhooks, mapped by webhook ID.
	 */
	public async fetchGuildWebhooks(guildId: Snowflake): Promise<Map<Snowflake, Webhook>> {
		const webhooks = await this.api.guilds.getWebhooks(guildId);
		const collection = new Map<Snowflake, Webhook>();

		for (const webhook of webhooks)
			collection.set(webhook.id, transformWebhook(this, webhook));

		return collection;
	}

	/**
	 * Fetches a guild's onboarding configuration.
	 *
	 * @param guildId The ID of the guild whose onboarding should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The guild's onboarding configuration.
	 */
	public async fetchGuildOnboarding(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<GuildOnboarding> {
		const onboarding = await this.api.guilds.getOnboarding(guildId, options);
		return transformGuildOnboarding(this, onboarding);
	}

	/**
	 * Edits a guild's onboarding configuration.
	 *
	 * @param guildId The ID of the guild whose onboarding should be edited.
	 * @param body The complete onboarding configuration.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated onboarding configuration.
	 */
	public async editGuildOnboarding(
		guildId: Snowflake,
		body: RESTPutAPIGuildOnboardingJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<GuildOnboarding> {
		const onboarding = await this.api.guilds.editOnboarding(guildId, body, options);

		return transformGuildOnboarding(this, onboarding);
	}

	/**
	 * Fetches every soundboard sound in a guild.
	 *
	 * @param guildId The ID of the guild whose sounds should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched sounds, mapped by sound ID.
	 */
	public async fetchGuildSoundboardSounds(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, SoundboardSound>> {
		const { items } = await this.api.guilds.getSoundboardSounds(guildId, options);
		const collection = new Map<Snowflake, SoundboardSound>();

		for (const sound of items)
			collection.set(sound.sound_id, transformSoundboardSound(this, sound));

		return collection;
	}

	/**
	 * Fetches a soundboard sound from a guild.
	 *
	 * @param guildId The ID of the guild that owns the sound.
	 * @param soundId The ID of the sound to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched soundboard sound.
	 */
	public async fetchGuildSoundboardSound(
		guildId: Snowflake,
		soundId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<SoundboardSound> {
		const sound = await this.api.guilds.getSoundboardSound(guildId, soundId, options);

		return transformSoundboardSound(this, sound);
	}

	/**
	 * Creates a soundboard sound in a guild.
	 *
	 * @param guildId The ID of the guild in which to create the sound.
	 * @param body The sound data and metadata.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created soundboard sound.
	 */
	public async createGuildSoundboardSound(
		guildId: Snowflake,
		body: RESTPostAPIGuildSoundboardSoundJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<SoundboardSound> {
		const sound = await this.api.guilds.createSoundboardSound(guildId, body, options);

		return transformSoundboardSound(this, sound);
	}

	/**
	 * Edits a soundboard sound in a guild.
	 *
	 * @param guildId The ID of the guild that owns the sound.
	 * @param soundId The ID of the sound to edit.
	 * @param body The sound metadata to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated soundboard sound.
	 */
	public async editGuildSoundboardSound(
		guildId: Snowflake,
		soundId: Snowflake,
		body: RESTPatchAPIGuildSoundboardSoundJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<SoundboardSound> {
		const sound = await this.api.guilds.editSoundboardSound(guildId, soundId, body, options);

		return transformSoundboardSound(this, sound);
	}

	/**
	 * Deletes a soundboard sound from a guild.
	 *
	 * @param guildId The ID of the guild that owns the sound.
	 * @param soundId The ID of the sound to delete.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the sound has been deleted.
	 */
	public async deleteGuildSoundboardSound(
		guildId: Snowflake,
		soundId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.guilds.deleteSoundboardSound(guildId, soundId, options);
	}

	/**
	 * Changes a guild's incident-action configuration.
	 *
	 * @param guildId The ID of the guild whose incident actions should be changed.
	 * @param body The incident-action timestamps to apply.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated incident-action data.
	 */
	public async editGuildIncidentActions(
		guildId: Snowflake,
		body: RESTPutAPIGuildIncidentActionsJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<GuildIncidentsData> {
		const incidents = await this.api.guilds.editIncidentActions(guildId, body, options);

		return transformGuildIncidentsData(incidents);
	}

	/**
	 * Fetches member counts for every role in a guild.
	 *
	 * @param guildId The ID of the guild whose role counts should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns Member counts keyed by role ID.
	 */
	public async fetchGuildRoleMemberCounts(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Record<Snowflake, number>> {
		return this.api.guilds.getRoleMemberCounts(guildId, options);
	}

	/**
	 * Resolves a guild from retained state or fetches and retains it.
	 *
	 * @param guildId The ID of the guild to fetch.
	 * @param query Query options controlling approximate member and presence counts.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched guild.
	 */
	public async fetchGuild(
		guildId: Snowflake,
		query?: RESTGetAPIGuildQuery,
		options?: ClientRESTFetchOptions
	): Promise<Guild> {
		if (!options?.force) {
			const retained = this.state.guilds.get(guildId);
			if (retained) return retained;
		}

		const guild = await this.api.guilds.get(guildId, query, resolveRESTFetchOptions(options));
		return this._upsertGuild(guild);
	}

	/**
	 * Resolves a guild member from retained state or fetches and retains it.
	 *
	 * @param guildId The ID of the guild to fetch the member from.
	 * @param userId The ID of the user to fetch as a member.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The fetched guild member.
	 */
	public async fetchGuildMember(
		guildId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<Member> {
		if (!options?.force) {
			const retained = this.state.members.get(memberKey(guildId, userId));
			if (retained) return retained;
		}

		const member = await this.api.guilds.getMember(
			guildId,
			userId,
			resolveRESTFetchOptions(options)
		);
		return this._upsertMember(guildId, member);
	}

	/**
	 * Fetches a member's combined guild permissions from Discord.
	 *
	 * @remarks
	 * Always requests Discord without reading or modifying retained state.
	 * @param guildId The ID of the guild in which to resolve permissions.
	 * @param userId The ID of the user whose permissions should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The computed permissions returned by Discord.
	 */
	public async fetchGuildMemberPermissions(
		guildId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<PermissionsBitField> {
		const data = (await this.rest.get(
			`/guilds/${guildId}/permissions/member/${userId}`,
			options
		)) as APIPermissionsResponse;

		return new PermissionsBitField(BigInt(data.permissions));
	}

	/**
	 * Fetches all members of a guild from the API.
	 *
	 * @param guildId The ID of the guild to fetch members from.
	 * @param query Pagination options controlling the member range and limit.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns A map of the fetched members.
	 */
	public async bulkFetchGuildMembers(
		guildId: Snowflake,
		query?: RESTGetAPIGuildMembersQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Member>> {
		const members = await this.api.guilds.getMembers(guildId, query, options);
		const collection = new Map<Snowflake, Member>();

		for (const member of members) {
			const guildMember = this._upsertMember(guildId, member);
			collection.set(guildMember.id, guildMember);
		}

		return collection;
	}

	/**
	 * Fetches guild members and updates retained member state.
	 *
	 * @param guildId The ID of the guild whose members should be fetched.
	 * @param query Pagination options controlling the member range and limit.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched members, mapped by user ID.
	 */
	public async fetchGuildMembers(
		guildId: Snowflake,
		query?: RESTGetAPIGuildMembersQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Member>> {
		return this.bulkFetchGuildMembers(guildId, query, options);
	}

	//#endregion Guild Methods

	//#region Webhook Methods

	/**
	 * Fetches a webhook.
	 *
	 * @param webhookId The ID of the webhook to fetch.
	 * @param options Optional webhook-token authentication and request cancellation.
	 * @returns The fetched webhook.
	 */
	public async fetchWebhook(
		webhookId: Snowflake,
		options?: ClientWebhookRequestOptions
	): Promise<Webhook> {
		const webhook = await this.api.webhooks.get(webhookId, options);
		return transformWebhook(this, webhook);
	}

	/**
	 * Edits a webhook.
	 *
	 * @param webhookId The ID of the webhook to edit.
	 * @param body The webhook fields to update.
	 * @param options Optional token authentication, audit-log reason, and cancellation.
	 * @returns The updated webhook.
	 */
	public async editWebhook(
		webhookId: Snowflake,
		body: RESTPatchAPIWebhookJSONBody,
		options?: ClientWebhookAuditLogOptions
	): Promise<Webhook> {
		const webhook = await this.api.webhooks.edit(webhookId, body, options);
		return transformWebhook(this, webhook);
	}

	/**
	 * Deletes a webhook.
	 *
	 * @param webhookId The ID of the webhook to delete.
	 * @param options Optional token authentication, audit-log reason, and cancellation.
	 * @returns A promise that resolves once the webhook has been deleted.
	 */
	public async deleteWebhook(
		webhookId: Snowflake,
		options?: ClientWebhookAuditLogOptions
	): Promise<void> {
		return this.api.webhooks.delete(webhookId, options);
	}

	/**
	 * Executes a webhook and waits for the created message.
	 *
	 * @param webhookId The ID of the webhook to execute.
	 * @param token The webhook token.
	 * @param body The message payload with `wait` set to true.
	 * @param options Options for cancelling the REST request.
	 * @returns The created webhook message.
	 */
	public async executeWebhook(
		webhookId: Snowflake,
		token: string,
		body: CreateWebhookMessageOptions & { wait: true },
		options?: ClientRESTRequestOptions
	): Promise<Message>;
	/**
	 * Executes a webhook without waiting for a message response.
	 *
	 * @param webhookId The ID of the webhook to execute.
	 * @param token The webhook token.
	 * @param body The message payload with `wait` omitted or false.
	 * @param options Options for cancelling the REST request.
	 * @returns Null after Discord accepts the webhook execution.
	 */
	public async executeWebhook(
		webhookId: Snowflake,
		token: string,
		body: CreateWebhookMessageOptions & { wait?: false },
		options?: ClientRESTRequestOptions
	): Promise<null>;
	public async executeWebhook(
		webhookId: Snowflake,
		token: string,
		body: CreateWebhookMessageOptions,
		options?: ClientRESTRequestOptions
	): Promise<Message | null> {
		body = Client._withWebhookComponents(body);
		if (body.wait) {
			const message = await this.api.webhooks.execute(
				webhookId,
				token,
				{ ...body, wait: true },
				options
			);
			return this._upsertMessage(message);
		}

		await this.api.webhooks.execute(webhookId, token, { ...body, wait: false }, options);
		return null;
	}

	/**
	 * Asks Discord to keep a webhook message's components. Without this, Discord drops them,
	 * including the containers and text of the newer message layout.
	 *
	 * @param body The webhook message.
	 * @returns The message, with components turned on when it has any.
	 */
	private static _withWebhookComponents<
		Body extends { components?: unknown; with_components?: boolean }
	>(body: Body): Body {
		if (
			body.with_components !== undefined ||
			!Array.isArray(body.components) ||
			!body.components.length
		)
			return body;
		return { ...body, with_components: true };
	}

	/**
	 * Executes a Slack-compatible webhook.
	 *
	 * @param webhookId The ID of the webhook to execute.
	 * @param token The webhook token.
	 * @param body The Slack event payload.
	 * @param query Query parameters controlling thread and wait behavior.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once Discord accepts the payload.
	 */
	public async executeSlackWebhook(
		webhookId: Snowflake,
		token: string,
		body: unknown,
		query?: RESTPostAPIWebhookWithTokenSlackQuery,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.webhooks.executeSlack(webhookId, token, body, query, options);
	}

	/**
	 * Executes a GitHub-compatible webhook.
	 *
	 * @param webhookId The ID of the webhook to execute.
	 * @param token The webhook token.
	 * @param body The GitHub event payload.
	 * @param query Query parameters controlling thread and wait behavior.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once Discord accepts the payload.
	 */
	public async executeGitHubWebhook(
		webhookId: Snowflake,
		token: string,
		body: unknown,
		query?: RESTPostAPIWebhookWithTokenGitHubQuery,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.webhooks.executeGitHub(webhookId, token, body, query, options);
	}

	/**
	 * Fetches a webhook message and inserts or updates it in the message cache.
	 *
	 * @param webhookId The ID of the webhook that created the message.
	 * @param token The webhook token.
	 * @param messageId The ID of the message to fetch.
	 * @param query Query parameters identifying the containing thread.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched webhook message.
	 */
	public async fetchWebhookMessage(
		webhookId: Snowflake,
		token: string,
		messageId: Snowflake,
		query?: RESTGetAPIWebhookWithTokenMessageQuery,
		options?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.webhooks.getMessage(
			webhookId,
			token,
			messageId,
			query,
			options
		);

		return this._upsertMessage(message);
	}

	/**
	 * Edits a webhook message and updates it in the message cache.
	 *
	 * @param webhookId The ID of the webhook that created the message.
	 * @param token The webhook token.
	 * @param messageId The ID of the message to edit.
	 * @param body The message fields and optional files to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated webhook message.
	 */
	public async editWebhookMessage(
		webhookId: Snowflake,
		token: string,
		messageId: Snowflake,
		body: EditWebhookMessageOptions,
		options?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.webhooks.editMessage(
			webhookId,
			token,
			messageId,
			Client._withWebhookComponents(body),
			options
		);

		return this._upsertMessage(message);
	}

	/**
	 * Deletes a webhook message and removes it from the message cache.
	 *
	 * @param webhookId The ID of the webhook that created the message.
	 * @param token The webhook token.
	 * @param messageId The ID of the message to delete.
	 * @param query Query parameters identifying the containing thread.
	 * @param options Options for cancelling the REST request.
	 * @returns The removed cached message, or null when it was not cached.
	 */
	public async deleteWebhookMessage(
		webhookId: Snowflake,
		token: string,
		messageId: Snowflake,
		query?: ClientWebhookMessageDeleteQuery,
		options?: ClientRESTRequestOptions
	): Promise<Message | null> {
		await this.api.webhooks.deleteMessage(webhookId, token, messageId, query, options);
		const message = this.state.messages.peek(messageId) ?? null;
		this.state.messages.delete(messageId);
		return message;
	}

	//#endregion Webhook Methods

	//#region Thread Methods

	/**
	 * Adds the current user to a thread.
	 *
	 * @param threadId The ID of the thread to join.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached thread, or null when the thread is not cached.
	 */
	public async joinThread(
		threadId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ThreadChannel | null> {
		await this.api.threads.join(threadId, options);
		const channel = this.state.channels.get(threadId);
		return channel?.isThread() ? channel : null;
	}

	/**
	 * Adds a user to a thread.
	 *
	 * @param threadId The ID of the thread to modify.
	 * @param userId The ID of the user to add.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached thread, or null when the thread is not cached.
	 */
	public async addThreadMember(
		threadId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ThreadChannel | null> {
		await this.api.threads.addMember(threadId, userId, options);
		const channel = this.state.channels.get(threadId);
		return channel?.isThread() ? channel : null;
	}

	/**
	 * Removes the current user from a thread.
	 *
	 * @param threadId The ID of the thread to leave.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached thread, or null when the thread is not cached.
	 */
	public async leaveThread(
		threadId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ThreadChannel | null> {
		await this.api.threads.leave(threadId, options);
		const channel = this.state.channels.get(threadId);
		return channel?.isThread() ? channel : null;
	}

	/**
	 * Removes a user from a thread.
	 *
	 * @param threadId The ID of the thread to modify.
	 * @param userId The ID of the user to remove.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached thread, or null when the thread is not cached.
	 */
	public async removeThreadMember(
		threadId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ThreadChannel | null> {
		await this.api.threads.removeMember(threadId, userId, options);
		const channel = this.state.channels.get(threadId);
		return channel?.isThread() ? channel : null;
	}

	/**
	 * Fetches a user's thread membership.
	 *
	 * @param threadId The ID of the thread.
	 * @param userId The ID of the user whose membership should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched thread membership.
	 */
	public async fetchThreadMember(
		threadId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ThreadMember> {
		const member = await this.api.threads.getMember(threadId, userId, options);
		const channel = this.state.channels.get(threadId);
		const guildId = channel?.isGuildBased() ? channel.guildId : undefined;

		return transformThreadMember(member, this, guildId);
	}

	/**
	 * Fetches every member of a thread.
	 *
	 * @param threadId The ID of the thread whose members should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched thread memberships.
	 */
	public async fetchThreadMembers(
		threadId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ThreadMember[]> {
		const members = await this.api.threads.getAllMembers(threadId, options);
		const channel = this.state.channels.get(threadId);
		const guildId = channel?.isGuildBased() ? channel.guildId : undefined;

		return members.map(member => transformThreadMember(member, this, guildId));
	}

	//#endregion Thread Methods

	//#region Stage Instance Methods

	/**
	 * Creates a stage instance.
	 *
	 * @param body The stage channel, topic, privacy level, and optional event ID.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The created stage instance.
	 */
	public async createStageInstance(
		body: RESTPostAPIStageInstanceJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<StageInstance> {
		const instance = await this.api.stageInstances.create(body, options);
		return transformStageInstance(instance);
	}

	/**
	 * Fetches the stage instance associated with a channel.
	 *
	 * @param channelId The ID of the stage channel.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched stage instance.
	 */
	public async fetchStageInstance(
		channelId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<StageInstance> {
		const instance = await this.api.stageInstances.get(channelId, options);
		return transformStageInstance(instance);
	}

	/**
	 * Edits a stage instance.
	 *
	 * @param channelId The ID of the stage channel.
	 * @param body The stage instance fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated stage instance.
	 */
	public async editStageInstance(
		channelId: Snowflake,
		body: RESTPatchAPIStageInstanceJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<StageInstance> {
		const instance = await this.api.stageInstances.edit(channelId, body, options);

		return transformStageInstance(instance);
	}

	/**
	 * Deletes a stage instance.
	 *
	 * @param channelId The ID of the stage channel.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns A promise that resolves once the stage instance has been deleted.
	 */
	public async deleteStageInstance(
		channelId: Snowflake,
		options?: ClientRESTAuditLogOptions
	): Promise<void> {
		return this.api.stageInstances.delete(channelId, options);
	}

	//#endregion Stage Instance Methods

	//#region Sticker Methods

	/**
	 * Fetches a sticker pack.
	 *
	 * @param packId The ID of the sticker pack to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched sticker pack.
	 */
	public async fetchStickerPack(
		packId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<StickerPack> {
		const pack = await this.api.stickers.getStickerPack(packId, options);
		return transformStickerPack(this, pack);
	}

	/**
	 * Fetches every available sticker pack.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched sticker packs, mapped by pack ID.
	 */
	public async fetchStickerPacks(
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, StickerPack>> {
		const { sticker_packs: packs } = await this.api.stickers.getStickers(options);
		const collection = new Map<Snowflake, StickerPack>();

		for (const pack of packs) collection.set(pack.id, transformStickerPack(this, pack));

		return collection;
	}

	/**
	 * Fetches every available sticker pack through the deprecated Nitro alias.
	 *
	 * @deprecated Use {@link fetchStickerPacks} instead.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched sticker packs, mapped by pack ID.
	 */
	public async fetchNitroStickerPacks(
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, StickerPack>> {
		const { sticker_packs: packs } = await this.api.stickers.getNitroStickers(options);
		const collection = new Map<Snowflake, StickerPack>();

		for (const pack of packs) collection.set(pack.id, transformStickerPack(this, pack));

		return collection;
	}

	/**
	 * Fetches a sticker by ID.
	 *
	 * @param stickerId The ID of the sticker to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched sticker.
	 */
	public async fetchSticker(
		stickerId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Sticker> {
		const sticker = await this.api.stickers.get(stickerId, options);
		return transformSticker(this, sticker);
	}

	//#endregion Sticker Methods

	//#region Soundboard Methods

	/**
	 * Fetches Discord's default soundboard sounds.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns The default sounds, mapped by sound ID.
	 */
	public async fetchDefaultSoundboardSounds(
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, SoundboardSound>> {
		const sounds = await this.api.soundboardSounds.getSoundboardDefaultSounds(options);
		const collection = new Map<Snowflake, SoundboardSound>();

		for (const sound of sounds)
			collection.set(sound.sound_id, transformSoundboardSound(this, sound));

		return collection;
	}

	//#endregion Soundboard Methods

	//#region User Methods

	/**
	 * Resolves a user from retained state or fetches and retains them.
	 *
	 * @param userId The ID of the user to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched user.
	 */
	public async fetchUser(userId: Snowflake, options?: ClientRESTFetchOptions): Promise<User> {
		if (!options?.force) {
			const retained = this.state.users.get(userId);
			if (retained) return retained;
		}

		const user = await this.api.users.get(userId, resolveRESTFetchOptions(options));
		return this._upsertUser(user);
	}

	/**
	 * Resolves the current user or refreshes both retained state and `client.user`.
	 *
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The current user.
	 */
	public async fetchCurrentUser(options?: ClientRESTFetchOptions): Promise<User> {
		if (!options?.force && Object.hasOwn(this, "user")) return this.user;

		const user = this._upsertUser(
			await this.api.users.getCurrent(resolveRESTFetchOptions(options))
		);
		this.setCurrentUser(user);
		return user;
	}

	/**
	 * Fetches guilds the current user belongs to.
	 *
	 * @remarks Discord returns partial guilds from this endpoint, so they are not
	 * inserted into the full guild cache.
	 * @param query Pagination options controlling the guild range and limit.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The partial guilds, mapped by guild ID.
	 */
	public async fetchCurrentUserGuilds(
		query?: RESTGetAPICurrentUserGuildsQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, PartialGuild>> {
		const guilds = await this.api.users.getGuilds(query, options);
		const collection = new Map<Snowflake, PartialGuild>();

		for (const guild of guilds) collection.set(guild.id, transformPartialGuild(guild));

		return collection;
	}

	/**
	 * Leaves a guild and clears all of its cached entities.
	 *
	 * @param guildId The ID of the guild to leave.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached guild before leaving, or null when it was not cached.
	 */
	public async leaveGuild(
		guildId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Guild | null> {
		await this.api.users.leaveGuild(guildId, options);
		const guild = this.state.guilds.peek(guildId) ?? null;
		this.state.evictGuild(guildId);
		return guild;
	}

	/**
	 * Edits the current user and updates both the user cache and `client.user`.
	 *
	 * @param body The username, avatar, or banner fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated current user.
	 */
	public async editCurrentUser(
		body: RESTPatchAPICurrentUserJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<User> {
		const user = this._upsertUser(await this.api.users.edit(body, options));
		this.setCurrentUser(user);
		return user;
	}

	/**
	 * Resolves the current user's guild member from retained state or fetches it.
	 *
	 * @param guildId The ID of the guild containing the current user.
	 * @param options Options for cancelling the REST request.
	 * @returns The current user's guild member.
	 */
	public async fetchCurrentGuildMember(
		guildId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<Member> {
		if (!options?.force && Object.hasOwn(this, "user")) {
			const retained = this.state.members.get(memberKey(guildId, this.user.id));
			if (retained) return retained;
		}

		const member = await this.api.users.getGuildMember(
			guildId,
			resolveRESTFetchOptions(options)
		);
		return this._upsertMember(guildId, member);
	}

	/**
	 * Edits the current user's member record in a guild.
	 *
	 * @param guildId The ID of the guild containing the current user.
	 * @param body The current member fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The updated current user's guild member.
	 */
	public async editCurrentGuildMember(
		guildId: Snowflake,
		body?: RESTPatchAPICurrentGuildMemberJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<Member> {
		const member = await this.api.users.editCurrentGuildMember(guildId, body, options);

		return this._upsertMember(guildId, member);
	}

	/**
	 * Opens a direct-message channel with a user.
	 *
	 * @remarks Returns the retained channel without making a REST request when
	 * the channel cache already contains a DM for the recipient. Disabled channel
	 * retention or `force: true` causes this method to resolve the channel through
	 * REST.
	 *
	 * @param userId The ID of the user with whom to open the DM.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The direct-message channel.
	 */
	public async createDMChannel(
		userId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<DMChannel> {
		if (!options?.force) {
			const retained = this.state.getDMChannel(userId);
			if (retained) return retained;
		}

		const data = await this.api.users.createDM(userId, resolveRESTFetchOptions(options));
		const channel = this._upsertChannel(resolveAPIChannelPayload(data));

		if (!channel.isDMBased() || channel.type !== ChannelType.DM) {
			throw new TypeError("Discord returned a non-DM channel when opening a DM.");
		}

		return channel;
	}

	/**
	 * Creates a direct message to a user.
	 *
	 * @remarks Reuses a retained DM channel for the recipient when one exists.
	 * Otherwise, this method opens the DM channel before creating the message.
	 *
	 * @param userId The ID of the user to message.
	 * @param body The message payload and optional files.
	 * @param options Options for controlling retained-state resolution and cancelling the REST requests.
	 * @returns The created direct message.
	 */
	public async createDMMessage(
		userId: Snowflake,
		body: CreateMessageOptions,
		options?: ClientRESTFetchOptions
	): Promise<Message> {
		const channel = await this.createDMChannel(userId, options);
		return this.createChannelMessage(channel.id, body, resolveRESTFetchOptions(options));
	}

	/**
	 * Fetches the current user's external account connections.
	 *
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The current user's external connections.
	 */
	public async fetchCurrentUserConnections(
		options?: ClientRESTRequestOptions
	): Promise<UserConnection[]> {
		const connections = await this.api.users.getConnections(options);
		return connections.map(transformUserConnection);
	}

	/**
	 * Fetches the current user's linked-role data for an application.
	 *
	 * @param applicationId The ID of the application that owns the linked-role data.
	 * @param options Options for cancelling the REST request.
	 * @returns The current application role connection.
	 */
	public async fetchApplicationRoleConnection(
		applicationId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationRoleConnection> {
		const connection = await this.api.users.getApplicationRoleConnection(
			applicationId,
			options
		);

		return transformApplicationRoleConnection(connection);
	}

	/**
	 * Updates the current user's linked-role data for an application.
	 *
	 * @param applicationId The ID of the application that owns the linked-role data.
	 * @param body The platform identity and metadata values to publish.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated application role connection.
	 */
	public async updateApplicationRoleConnection(
		applicationId: Snowflake,
		body: RESTPutAPICurrentUserApplicationRoleConnectionJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationRoleConnection> {
		const connection = await this.api.users.updateApplicationRoleConnection(
			applicationId,
			body,
			options
		);

		return transformApplicationRoleConnection(connection);
	}

	//#endregion User Methods

	//#region Voice Methods

	/**
	 * Fetches every available Discord voice region.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns The available voice regions.
	 */
	public async fetchVoiceRegions(options?: ClientRESTRequestOptions): Promise<VoiceRegion[]> {
		const regions = await this.api.voice.getVoiceRegions(options);
		return regions.map(region => transformVoiceRegion(region));
	}

	/**
	 * Resolves a user's voice state from retained state or fetches and retains it.
	 *
	 * @param guildId The ID of the guild containing the voice state.
	 * @param userId The ID of the user whose voice state should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched voice state.
	 */
	public async fetchUserVoiceState(
		guildId: Snowflake,
		userId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<VoiceState> {
		if (!options?.force) {
			const retained = this.state.voiceStates.get(memberKey(guildId, userId));
			if (retained) return retained;
		}

		const state = await this.api.voice.getUserVoiceState(
			guildId,
			userId,
			resolveRESTFetchOptions(options)
		);

		return this._upsertVoiceState(guildId, state);
	}

	/**
	 * Resolves the current user's voice state from retained state or fetches and retains it.
	 *
	 * @param guildId The ID of the guild containing the voice state.
	 * @param options Options for controlling retained-state resolution and cancelling the REST request.
	 * @returns The fetched voice state.
	 */
	public async fetchCurrentUserVoiceState(
		guildId: Snowflake,
		options?: ClientRESTFetchOptions
	): Promise<VoiceState> {
		if (!options?.force && Object.hasOwn(this, "user")) {
			const retained = this.state.voiceStates.get(memberKey(guildId, this.user.id));
			if (retained) return retained;
		}

		const state = await this.api.voice.getVoiceState(
			guildId,
			resolveRESTFetchOptions(options)
		);
		return this._upsertVoiceState(guildId, state);
	}

	/**
	 * Edits a user's voice state.
	 *
	 * @param guildId The ID of the guild containing the voice state.
	 * @param userId The ID of the user whose state should be edited.
	 * @param body The channel or suppression fields to update.
	 * @param options Options for the audit-log reason and request cancellation.
	 * @returns The cached voice state, or null when it was not cached.
	 */
	public async editUserVoiceState(
		guildId: Snowflake,
		userId: Snowflake,
		body: RESTPatchAPIGuildVoiceStateUserJSONBody,
		options?: ClientRESTAuditLogOptions
	): Promise<VoiceState | null> {
		await this.api.voice.editUserVoiceState(guildId, userId, body, options);

		return this.state.voiceStates.get(memberKey(guildId, userId)) ?? null;
	}

	/**
	 * Edits the current user's voice state.
	 *
	 * @param guildId The ID of the guild containing the voice state.
	 * @param body The channel or request-to-speak fields to update.
	 * @param options Options for cancelling the REST request.
	 * @returns The cached voice state, or null when it was not cached.
	 */
	public async editCurrentUserVoiceState(
		guildId: Snowflake,
		body?: RESTPatchAPIGuildVoiceStateCurrentMemberJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<VoiceState | null> {
		await this.api.voice.editVoiceState(guildId, body, options);
		return this.user
			? (this.state.voiceStates.get(memberKey(guildId, this.user.id)) ?? null)
			: null;
	}

	//#endregion Voice Methods

	//#region Monetization Methods

	/**
	 * Fetches every SKU owned by an application.
	 *
	 * @param applicationId The ID of the application whose SKUs should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched SKUs, mapped by SKU ID.
	 */
	public async fetchSKUs(
		applicationId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, SKU>> {
		const skus = await this.api.monetization.getSKUs(applicationId, options);
		const collection = new Map<Snowflake, SKU>();

		for (const sku of skus) collection.set(sku.id, transformSKU(sku));
		return collection;
	}

	/**
	 * Fetches subscriptions for a SKU.
	 *
	 * @param skuId The ID of the SKU whose subscriptions should be fetched.
	 * @param query Pagination and user filters for the request.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched subscriptions, mapped by subscription ID.
	 */
	public async fetchSKUSubscriptions(
		skuId: Snowflake,
		query?: RESTGetAPISKUSubscriptionsQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Subscription>> {
		const subscriptions = await this.api.monetization.getSKUSubscriptions(
			skuId,
			query,
			options
		);
		const collection = new Map<Snowflake, Subscription>();

		for (const subscription of subscriptions)
			collection.set(subscription.id, transformSubscription(subscription));

		return collection;
	}

	/**
	 * Fetches a subscription for a SKU.
	 *
	 * @param skuId The ID of the SKU that owns the subscription.
	 * @param subscriptionId The ID of the subscription to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched subscription.
	 */
	public async fetchSKUSubscription(
		skuId: Snowflake,
		subscriptionId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Subscription> {
		const subscription = await this.api.monetization.getSKUSubscription(
			skuId,
			subscriptionId,
			options
		);

		return transformSubscription(subscription);
	}

	/**
	 * Fetches entitlements for an application.
	 *
	 * @param applicationId The ID of the application whose entitlements should be fetched.
	 * @param query Filters and pagination options for the request.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched entitlements, mapped by entitlement ID.
	 */
	public async fetchEntitlements(
		applicationId: Snowflake,
		query?: RESTGetAPIEntitlementsQuery,
		options?: ClientRESTRequestOptions
	): Promise<Map<Snowflake, Entitlement>> {
		const entitlements = await this.api.monetization.getEntitlements(
			applicationId,
			query,
			options
		);
		const collection = new Map<Snowflake, Entitlement>();

		for (const entitlement of entitlements)
			collection.set(entitlement.id, transformEntitlement(entitlement));

		return collection;
	}

	/**
	 * Fetches an entitlement for an application.
	 *
	 * @param applicationId The ID of the application that owns the entitlement.
	 * @param entitlementId The ID of the entitlement to fetch.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched entitlement.
	 */
	public async fetchEntitlement(
		applicationId: Snowflake,
		entitlementId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Entitlement> {
		const entitlement = await this.api.monetization.getEntitlement(
			applicationId,
			entitlementId,
			options
		);

		return transformEntitlement(entitlement);
	}

	/**
	 * Creates a test entitlement for an application.
	 *
	 * @param applicationId The ID of the application that owns the SKU.
	 * @param body The SKU and user or guild for the test entitlement.
	 * @param options Options for cancelling the REST request.
	 * @returns The partial test entitlement returned by Discord.
	 */
	public async createTestEntitlement(
		applicationId: Snowflake,
		body: RESTPostAPIEntitlementJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<PartialEntitlement> {
		const entitlement = await this.api.monetization.createTestEntitlement(
			applicationId,
			body,
			options
		);

		if (!entitlement.id)
			throw new Error("Discord returned a test entitlement without an id.");

		return transformPartialEntitlement({
			...entitlement,
			id: entitlement.id
		});
	}

	/**
	 * Deletes a test entitlement.
	 *
	 * @param applicationId The ID of the application that owns the entitlement.
	 * @param entitlementId The ID of the test entitlement to delete.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the entitlement has been deleted.
	 */
	public async deleteTestEntitlement(
		applicationId: Snowflake,
		entitlementId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.monetization.deleteTestEntitlement(applicationId, entitlementId, options);
	}

	/**
	 * Marks a consumable entitlement as consumed.
	 *
	 * @param applicationId The ID of the application that owns the entitlement.
	 * @param entitlementId The ID of the entitlement to consume.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the entitlement has been consumed.
	 */
	public async consumeEntitlement(
		applicationId: Snowflake,
		entitlementId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.monetization.consumeEntitlement(applicationId, entitlementId, options);
	}

	//#endregion Monetization Methods

	//#region OAuth2 Methods

	/**
	 * Generates an OAuth2 authorization URL.
	 *
	 * @param query The client, scopes, redirect URI, and authorization behavior.
	 * @returns The URL to which the user should be redirected.
	 */
	public generateOAuth2AuthorizationURL(query: RESTOAuth2AuthorizationQuery): string {
		return this.api.oauth2.generateAuthorizationURL(query);
	}

	/**
	 * Exchanges an OAuth2 authorization code for credentials.
	 *
	 * @param body The authorization code, redirect URI, and optional client credentials.
	 * @param options Options for cancelling the REST request.
	 * @returns The issued OAuth2 credentials.
	 */
	public async exchangeOAuth2Token(
		body: RESTPostOAuth2AccessTokenURLEncodedData,
		options?: ClientRESTRequestOptions
	): Promise<OAuth2Token> {
		const token = await this.api.oauth2.tokenExchange(body, options);
		return transformOAuth2Token(token);
	}

	/**
	 * Refreshes OAuth2 credentials.
	 *
	 * @param body The refresh token and optional client credentials.
	 * @param options Options for cancelling the REST request.
	 * @returns The refreshed OAuth2 credentials.
	 */
	public async refreshOAuth2Token(
		body: RESTPostOAuth2RefreshTokenURLEncodedData,
		options?: ClientRESTRequestOptions
	): Promise<OAuth2Token> {
		const token = await this.api.oauth2.refreshToken(body, options);
		return transformOAuth2Token(token);
	}

	/**
	 * Obtains an OAuth2 token through the client-credentials grant.
	 *
	 * @param body The requested scopes for the client-credentials grant.
	 * @param options Options for cancelling the REST request.
	 * @returns The issued OAuth2 credentials without a refresh token.
	 */
	public async fetchOAuth2ClientCredentialsToken(
		body: RESTPostOAuth2ClientCredentialsURLEncodedData,
		options?: ClientRESTRequestOptions
	): Promise<OAuth2Token> {
		const token = await this.api.oauth2.getToken(body, options);
		return transformOAuth2Token(token);
	}

	/**
	 * Fetches OAuth2 application information for the current bot.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns The current bot application.
	 */
	public async fetchCurrentBotApplication(
		options?: ClientRESTRequestOptions
	): Promise<Application> {
		const application = await this.api.oauth2.getCurrentBotApplicationInformation(options);

		return transformApplication(this, application);
	}

	/**
	 * Fetches authorization information for the current bearer token.
	 *
	 * @param options Options for cancelling the REST request.
	 * @returns The current OAuth2 authorization.
	 */
	public async fetchCurrentOAuth2Authorization(
		options?: ClientRESTRequestOptions
	): Promise<OAuth2Authorization> {
		const authorization = await this.api.oauth2.getCurrentAuthorizationInformation(options);

		if (authorization.user) this._upsertUser(authorization.user);
		return transformOAuth2Authorization(this, authorization);
	}

	/**
	 * Revokes an OAuth2 access or refresh token.
	 *
	 * @param applicationId The ID of the OAuth2 application.
	 * @param applicationSecret The application's client secret.
	 * @param body The token and optional token-type hint.
	 * @param options Options for cancelling the REST request.
	 * @returns A promise that resolves once the token has been revoked.
	 */
	public async revokeOAuth2Token(
		applicationId: Snowflake,
		applicationSecret: string,
		body: RESTPostOAuth2TokenRevocationQuery,
		options?: ClientRESTRequestOptions
	): Promise<void> {
		return this.api.oauth2.revokeToken(applicationId, applicationSecret, body, options);
	}

	//#endregion OAuth2 Methods

	//#region Poll Methods

	/**
	 * Fetches users who voted for a poll answer and updates the user cache.
	 *
	 * @param channelId The ID of the channel containing the poll message.
	 * @param messageId The ID of the message containing the poll.
	 * @param answerId The ID of the answer whose voters should be fetched.
	 * @param query Pagination options for the voters request.
	 * @param options Options for cancelling the REST request.
	 * @returns The fetched users.
	 */
	public async fetchPollAnswerVoters(
		channelId: Snowflake,
		messageId: Snowflake,
		answerId: number,
		query?: RESTGetAPIPollAnswerVotersQuery,
		options?: ClientRESTRequestOptions
	): Promise<User[]> {
		const { users } = await this.api.poll.getAnswerVoters(
			channelId,
			messageId,
			answerId,
			query,
			options
		);

		return users.map(user => this._upsertUser(user));
	}

	/**
	 * Immediately expires a poll and updates its message in the message cache.
	 *
	 * @param channelId The ID of the channel containing the poll message.
	 * @param messageId The ID of the message containing the poll.
	 * @param options Options for cancelling the REST request.
	 * @returns The poll message after expiration.
	 */
	public async expirePoll(
		channelId: Snowflake,
		messageId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<Message> {
		const message = await this.api.poll.expirePoll(channelId, messageId, options);

		return this._upsertMessage(message);
	}

	//#endregion Poll Methods

	//#region Role Connection Methods

	/**
	 * Fetches an application's linked-role metadata records.
	 *
	 * @param applicationId The ID of the application whose metadata should be fetched.
	 * @param options Options for cancelling the REST request.
	 * @returns The application's linked-role metadata records.
	 */
	public async fetchApplicationRoleConnectionMetadata(
		applicationId: Snowflake,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationRoleConnectionMetadata[]> {
		const metadata = await this.api.roleConnections.getMetadataRecords(
			applicationId,
			options
		);

		return metadata.map(record => transformApplicationRoleConnectionMetadata(record));
	}

	/**
	 * Replaces an application's linked-role metadata records.
	 *
	 * @param applicationId The ID of the application whose metadata should be replaced.
	 * @param body The complete linked-role metadata schema.
	 * @param options Options for cancelling the REST request.
	 * @returns The updated linked-role metadata records.
	 */
	public async updateApplicationRoleConnectionMetadata(
		applicationId: Snowflake,
		body: RESTPutAPIApplicationRoleConnectionMetadataJSONBody,
		options?: ClientRESTRequestOptions
	): Promise<ApplicationRoleConnectionMetadata[]> {
		const metadata = await this.api.roleConnections.updateMetadataRecords(
			applicationId,
			body,
			options
		);

		return metadata.map(record => transformApplicationRoleConnectionMetadata(record));
	}

	//#endregion Role Connection Methods

	/**
	 * Normalizes an archived thread response and retains its channels.
	 *
	 * @param parentChannelId The parent channel ID.
	 * @param data The raw archived-thread response.
	 * @returns The normalized thread list.
	 *
	 * @internal
	 */
	private createThreadList(
		parentChannelId: Snowflake,
		data: RESTGetAPIChannelUsersThreadsArchivedResult
	): ClientThreadList {
		const parent = this.state.channels.peek(parentChannelId);
		const fallbackGuildId = parent?.isGuildBased() ? parent.guildId : undefined;
		const threads = new Map<Snowflake, ThreadChannel>();

		for (const rawThread of data.threads) {
			const channel = this._upsertChannel(
				resolveAPIChannelPayload(rawThread, fallbackGuildId)
			);

			if (!channel.isThread()) {
				throw new Error(`Discord returned non-thread channel ${channel.id}.`);
			}

			threads.set(channel.id, channel);
		}

		const members = data.members.map(member =>
			transformThreadMember(member, this, fallbackGuildId)
		);

		return {
			threads,
			members,
			hasMore: data.has_more
		};
	}

	/**
	 * Normalizes application commands into an ID-keyed map.
	 *
	 * @param commands The raw application commands.
	 * @returns The normalized commands.
	 *
	 * @internal
	 */
	private createApplicationCommandCollection(
		commands: readonly APIApplicationCommand[]
	): Map<Snowflake, ApplicationCommand> {
		const collection = new Map<Snowflake, ApplicationCommand>();

		for (const command of commands) {
			collection.set(command.id, transformApplicationCommand(command));
		}

		return collection;
	}

	/**
	 * Replaces the current user property while preserving its readonly public
	 * descriptor.
	 *
	 * @param user The normalized current user.
	 *
	 * @internal
	 */
	private setCurrentUser(user: User): void {
		Object.defineProperty(this, "user", {
			value: user,
			writable: false,
			enumerable: false,
			configurable: true
		});
	}
}

/**
 * A normalized response from an archived-thread endpoint.
 */
export interface ClientThreadList {
	/**
	 * The fetched threads, mapped by thread ID.
	 */
	threads: Map<Snowflake, ThreadChannel>;

	/**
	 * Membership records included by Discord.
	 */
	members: ThreadMember[];

	/**
	 * Whether Discord has another page of archived threads.
	 */
	hasMore: boolean;
}

/**
 * A normalized response from the active guild threads endpoint.
 */
export interface ClientActiveThreadList {
	/**
	 * The active threads, mapped by thread ID.
	 */
	threads: Map<Snowflake, ThreadChannel>;

	/**
	 * Membership records included by Discord.
	 */
	members: ThreadMember[];
}

/**
 * The normalized result of a bulk guild ban.
 */
export interface ClientBulkBanResult {
	/**
	 * IDs of users Discord successfully banned.
	 */
	bannedUserIds: Snowflake[];

	/**
	 * IDs of users Discord could not ban.
	 */
	failedUserIds: Snowflake[];
}

/**
 * Guild message-search progress returned while Discord is still indexing.
 */
export interface ClientMessageSearchIndexNotReady {
	/**
	 * Discord's progress message.
	 */
	message: string;

	/**
	 * Discord's response code.
	 */
	code: number;

	/**
	 * The number of messages indexed so far.
	 */
	documentsIndexed: number;

	/**
	 * The number of seconds to wait before retrying.
	 */
	retryAfter: number;
}

/**
 * A normalized guild message-search result.
 */
export interface ClientMessageSearchResult {
	/**
	 * Whether Discord is performing a deep historical index.
	 */
	doingDeepHistoricalIndex: boolean;

	/**
	 * The number of messages indexed during the current operation.
	 */
	documentsIndexed: number | null;

	/**
	 * The total number of matching messages.
	 */
	totalResults: number;

	/**
	 * Matching messages grouped as Discord returned them.
	 */
	messages: Message[][];

	/**
	 * Threads containing matching messages, keyed by thread ID.
	 */
	threads: Map<Snowflake, ThreadChannel>;

	/**
	 * Membership records returned for joined result threads.
	 */
	members: ThreadMember[];
}

/**
 * Supplies a guild ID omitted by some channel REST responses.
 *
 * @param data The raw channel.
 * @param guildId The known guild ID.
 * @returns The channel payload with the available guild context.
 */
function resolveAPIChannelPayload(data: APIChannel, guildId?: Snowflake): APIChannel {
	if (!guildId || ("guild_id" in data && data.guild_id)) return data;

	return { ...data, guild_id: guildId } as APIChannel;
}

/**
 * Supplies the guild ID for a channel returned by a guild-scoped endpoint.
 *
 * @param data The raw guild channel.
 * @param guildId The owning guild ID.
 * @returns The channel payload with its guild context.
 */
function resolveAPIGuildChannelPayload(data: object, guildId: Snowflake): APIChannel {
	return { ...data, guild_id: guildId } as APIChannel;
}

/**
 * Removes cache-resolution controls before forwarding options to Discord's REST client.
 *
 * @param options The public cache-aware fetch options.
 * @returns REST-only request options, or undefined when no request options were provided.
 */
function resolveRESTFetchOptions(
	options?: ClientRESTFetchOptions
): ClientRESTRequestOptions | undefined {
	if (!options) return undefined;

	const requestOptions = { ...options };
	delete requestOptions.force;
	return requestOptions;
}

/**
 * Creates the composite key used by guild-scoped user records.
 *
 * @param guildId The guild ID.
 * @param userId The user ID.
 * @returns The state key.
 */
function memberKey(guildId: Snowflake, userId: Snowflake): `${Snowflake}:${Snowflake}` {
	return `${guildId}:${userId}`;
}

/**
 * Configuration used to construct a Client client.
 */
export interface ClientOptions {
	/**
	 * The gateway intents used to identify with Discord.
	 *
	 * @remarks Required by the default direct gateway. Redis workers inherit the relay's intents.
	 */
	intents?: GatewayIntentBits[];

	/**
	 * The gateway transport. Omit to connect directly through WebSocketManager.
	 */
	gateway?: Gateway;

	/**
	 * The shard IDs managed by this client process.
	 *
	 * @remarks IDs supplied by a parent sharding manager are used when omitted.
	 */
	shardIds?: WebSocketManagerOptions["shardIds"];

	/**
	 * The total number of shards used by the application.
	 *
	 * @remarks The count supplied by a parent sharding manager is used when omitted.
	 */
	shardCount?: WebSocketManagerOptions["shardCount"];

	/**
	 * The retention policies for the client's object stores.
	 */
	state?: StateOptions;

	/**
	 * Creates a cache-only client that neither joins a sharding manager nor sweeps REST handlers.
	 *
	 * @defaultValue `false`
	 *
	 * @internal
	 */
	mirror?: boolean;
}

/**
 * Gateway lifecycle states reported by a Client client.
 */
export const ClientStatus = {
	/**
	 * The client is idle and has not attempted to connect.
	 */
	Idle: "Idle",

	/**
	 * Every assigned gateway shard is synchronized.
	 */
	Ready: "Ready",

	/**
	 * The client is connecting and has not received Ready.
	 */
	Connecting: "Connecting"
} as const;

/**
 * A gateway lifecycle state reported by a Client client.
 */
export type ClientStatus = (typeof ClientStatus)[keyof typeof ClientStatus];
