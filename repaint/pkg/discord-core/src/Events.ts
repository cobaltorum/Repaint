import {
	GatewayDispatchEvents,
	type GatewayDispatchPayload,
	type Snowflake
} from "@discordjs/core";

import { GatewayEvents, type GatewayLifecycle } from "./gateway/Types.js";
import type Client from "./Client.js";
import type { Channel, ThreadChannel, ThreadMember } from "./structures/channels/index.js";
import type { Guild, Member, Role } from "./structures/guilds/index.js";
import type { Interaction } from "./structures/interactions/index.js";
import type { Message } from "./structures/messages/index.js";
import type { Presence } from "./structures/presences/index.js";
import type { VoiceState } from "./structures/voice/index.js";
import type { User } from "./structures/users/index.js";
import type {
	AuditLogEntry,
	AutoModerationActionExecution,
	AutoModerationRule,
	Ban,
	ChannelInfo,
	CreatedInvite,
	Entitlement,
	GatewayRateLimit,
	GuildApplicationCommandPermissions,
	GuildScheduledEvent,
	Integration,
	MessagePollVote,
	MessageReaction,
	MessageReactionAdd,
	MessageReactionRemoveAll,
	MessageReactionRemoveEmoji,
	SoundboardSound,
	StageInstance,
	Sticker,
	Subscription,
	ThreadMembersUpdate,
	TypingStart,
	VoiceChannelEffect,
	VoiceChannelStartTime,
	VoiceChannelStatus,
	VoiceServerUpdate
} from "./structures/index.js";
import type { Emoji } from "./structures/emojis/index.js";

/**
 * A property name from Discord's gateway dispatch event enum.
 */
type GatewayDispatchEventKey = keyof typeof GatewayDispatchEvents;

/**
 * Gateway event constants represented as ordinary string literal types.
 *
 * @remarks Discord exposes these values through a string enum. Converting each
 * value through a template literal preserves the uppercase wire name while
 * allowing raw strings such as `"MESSAGE_CREATE"` to participate in inference.
 */
type GatewayEventConstants = {
	readonly [Key in GatewayDispatchEventKey]: `${(typeof GatewayDispatchEvents)[Key]}`;
};

/**
 * Event name constants exposed by Client.
 */
export type EventConstants = GatewayEventConstants &
	typeof GatewayEvents & {
		/**
		 * Emitted for diagnostic messages produced by the client.
		 */
		readonly Debug: "DEBUG";

		/**
		 * Emitted for every Discord gateway dispatch before normalization.
		 */
		readonly Raw: "RAW";
	};

/**
 * Event names exposed by the client.
 *
 * @remarks Gateway event names are identical to Discord's uppercase wire names.
 */
export const Events = Object.freeze({
	...GatewayDispatchEvents,
	...GatewayEvents,
	Debug: "DEBUG",
	Raw: "RAW"
}) as Readonly<EventConstants>;
export type Events = (typeof Events)[keyof typeof Events];

/**
 * Gateway events for which Client exposes normalized structures or cache context.
 */
type ProcessedClientEvents = {
	[Key in GatewayLifecycle["type"]]: [event: GatewayLifecycle];
} & {
	/**
	 * Emitted when the client is ready.
	 */
	[Events.Ready]: [client: Client];

	/**
	 * Emitted for debugging purposes.
	 */
	[Events.Debug]: [message: string];

	/**
	 * Emitted for every Discord gateway dispatch before normalization.
	 */
	[Events.Raw]: [packet: GatewayDispatchPayload];

	/** Emitted when an auto-moderation rule executes an action. */
	[Events.AutoModerationActionExecution]: [execution: AutoModerationActionExecution];

	/** Emitted when Discord creates a channel. */
	[Events.ChannelCreate]: [channel: Channel];

	/** Emitted when Discord updates a channel. */
	[Events.ChannelUpdate]: [oldChannel: Channel | null, newChannel: Channel];

	/** Emitted when Discord deletes a channel. */
	[Events.ChannelDelete]: [channel: Channel | null, channelId: Snowflake];

	/** Emitted when Discord updates a channel's latest pin timestamp. */
	[Events.ChannelPinsUpdate]: [channel: Channel | null, lastPinTimestamp: string | null];

	/** Emitted with ephemeral information about guild channels. */
	[Events.ChannelInfo]: [info: ChannelInfo];

	/**
	 * Emitted when a thread is created or becomes visible. The flag identifies actual creation.
	 */
	[Events.ThreadCreate]: [thread: ThreadChannel, newlyCreated: boolean];

	/** Emitted when Discord updates a thread. */
	[Events.ThreadUpdate]: [oldThread: ThreadChannel | null, newThread: ThreadChannel];

	/** Emitted when Discord deletes a thread. */
	[Events.ThreadDelete]: [thread: ThreadChannel | null, threadId: Snowflake];

	/** Emitted when Discord synchronizes the client's visible threads. */
	[Events.ThreadListSync]: [threads: Map<Snowflake, ThreadChannel>, members: ThreadMember[]];

	/** Emitted when users join or leave a thread. */
	[Events.ThreadMembersUpdate]: [update: ThreadMembersUpdate];

	/** Emitted when the current user's thread membership changes. */
	[Events.ThreadMemberUpdate]: [member: ThreadMember, guildId: Snowflake];

	/** Emitted when Discord supplies a requested chunk of guild members. */
	[Events.GuildMembersChunk]: [members: Member[], presences: Presence[]];

	/** Emitted when a guild's integrations need to be refreshed. */
	[Events.GuildIntegrationsUpdate]: [guildId: Snowflake];

	/** Emitted when the current user changes. */
	[Events.UserUpdate]: [oldUser: User | null, newUser: User];

	/** Emitted when application-command permissions change. */
	[Events.ApplicationCommandPermissionsUpdate]: [
		permissions: GuildApplicationCommandPermissions
	];

	/** Emitted when an auto-moderation rule is created. */
	[Events.AutoModerationRuleCreate]: [rule: AutoModerationRule];

	/** Emitted when an auto-moderation rule is updated. */
	[Events.AutoModerationRuleUpdate]: [rule: AutoModerationRule];

	/** Emitted when an auto-moderation rule is deleted. */
	[Events.AutoModerationRuleDelete]: [rule: AutoModerationRule];

	/** Emitted when an entitlement is created. */
	[Events.EntitlementCreate]: [entitlement: Entitlement];

	/** Emitted when an entitlement is updated. */
	[Events.EntitlementUpdate]: [entitlement: Entitlement];

	/** Emitted when an entitlement is deleted. */
	[Events.EntitlementDelete]: [entitlement: Entitlement];

	/** Emitted when a guild audit-log entry is created. */
	[Events.GuildAuditLogEntryCreate]: [entry: AuditLogEntry];

	/** Emitted when a user is banned from a guild. */
	[Events.GuildBanAdd]: [ban: Ban, guildId: Snowflake];

	/** Emitted when a user's guild ban is removed. */
	[Events.GuildBanRemove]: [user: User, guildId: Snowflake];

	/** Emitted when a guild's emojis are replaced. */
	[Events.GuildEmojisUpdate]: [guildId: Snowflake, emojis: Emoji[]];

	/** Emitted when a guild scheduled event is created. */
	[Events.GuildScheduledEventCreate]: [event: GuildScheduledEvent];

	/** Emitted when a guild scheduled event is updated. */
	[Events.GuildScheduledEventUpdate]: [event: GuildScheduledEvent];

	/** Emitted when a guild scheduled event is deleted. */
	[Events.GuildScheduledEventDelete]: [event: GuildScheduledEvent];

	/** Emitted when a user subscribes to a guild scheduled event. */
	[Events.GuildScheduledEventUserAdd]: [
		eventId: Snowflake,
		userId: Snowflake,
		guildId: Snowflake
	];

	/** Emitted when a user unsubscribes from a guild scheduled event. */
	[Events.GuildScheduledEventUserRemove]: [
		eventId: Snowflake,
		userId: Snowflake,
		guildId: Snowflake
	];

	/** Emitted when a guild's soundboard sounds are replaced. */
	[Events.GuildSoundboardSoundsUpdate]: [guildId: Snowflake, sounds: SoundboardSound[]];

	/** Emitted when a guild soundboard sound is created. */
	[Events.GuildSoundboardSoundCreate]: [sound: SoundboardSound];

	/** Emitted when a guild soundboard sound is updated. */
	[Events.GuildSoundboardSoundUpdate]: [sound: SoundboardSound];

	/** Emitted when a guild soundboard sound is deleted. */
	[Events.GuildSoundboardSoundDelete]: [guildId: Snowflake, soundId: Snowflake];

	/** Emitted when a guild's stickers are replaced. */
	[Events.GuildStickersUpdate]: [guildId: Snowflake, stickers: Sticker[]];

	/** Emitted when a guild integration is created. */
	[Events.IntegrationCreate]: [integration: Integration];

	/** Emitted when a guild integration is updated. */
	[Events.IntegrationUpdate]: [integration: Integration];

	/** Emitted when a guild integration is deleted. */
	[Events.IntegrationDelete]: [
		integrationId: Snowflake,
		guildId: Snowflake,
		applicationId: Snowflake | null
	];

	/** Emitted when an invite is created. */
	[Events.InviteCreate]: [invite: CreatedInvite];

	/** Emitted when an invite is deleted. */
	[Events.InviteDelete]: [code: string, channelId: Snowflake, guildId: Snowflake | null];

	/** Emitted when a stage instance is created. */
	[Events.StageInstanceCreate]: [stageInstance: StageInstance];

	/** Emitted when a stage instance is updated. */
	[Events.StageInstanceUpdate]: [stageInstance: StageInstance];

	/** Emitted when a stage instance is deleted. */
	[Events.StageInstanceDelete]: [stageInstance: StageInstance];

	/** Emitted when a subscription is created. */
	[Events.SubscriptionCreate]: [subscription: Subscription];

	/** Emitted when a subscription is updated. */
	[Events.SubscriptionUpdate]: [subscription: Subscription];

	/** Emitted when a subscription is deleted. */
	[Events.SubscriptionDelete]: [subscription: Subscription];

	/** Emitted when Discord supplies a guild's soundboard sounds. */
	[Events.SoundboardSounds]: [guildId: Snowflake, sounds: SoundboardSound[]];

	/**
	 * Emitted when a guild role is created.
	 */
	[Events.GuildRoleCreate]: [role: Role];

	/**
	 * Emitted when a guild role is deleted.
	 */
	[Events.GuildRoleDelete]: [role: Role | null, guildId: Snowflake, roleId: Snowflake];

	/**
	 * Emitted when a guild role is updated.
	 */
	[Events.GuildRoleUpdate]: [oldRole: Role | null, newRole: Role];

	/**
	 * Emitted when a guild is created or becomes available/unavailable. Includes identity even when uncached.
	 */
	[Events.GuildCreate]: [guild: Guild | null, guildId: Snowflake, unavailable: boolean];

	/**
	 * Emitted when a guild is removed or temporarily unavailable. Only removal evicts retained state.
	 */
	[Events.GuildDelete]: [guild: Guild | null, guildId: Snowflake, unavailable: boolean];

	/**
	 * Emitted when a guild is updated.
	 */
	[Events.GuildUpdate]: [oldGuild: Guild | null, newGuild: Guild];

	/**
	 * Emitted when a member is added to a guild.
	 */
	[Events.GuildMemberAdd]: [member: Member];

	/**
	 * Emitted when a member is removed from a guild.
	 */
	[Events.GuildMemberRemove]: [member: Member | null, guildId: Snowflake, userId: Snowflake];

	/**
	 * Emitted when a member is updated in a guild.
	 */
	[Events.GuildMemberUpdate]: [oldMember: Member | null, newMember: Member];

	/**
	 * Emitted when Discord creates an interaction.
	 */
	[Events.InteractionCreate]: [interaction: Interaction];

	/**
	 * Emitted when Discord creates a message.
	 */
	[Events.MessageCreate]: [message: Message];

	/**
	 * Emitted when Discord updates a message.
	 */
	[Events.MessageUpdate]: [oldMessage: Message | null, newMessage: Message];

	/**
	 * Emitted when Discord deletes a message.
	 */
	[Events.MessageDelete]: [
		message: Message | null,
		channelId: Snowflake,
		messageId: Snowflake,
		guildId: Snowflake | null
	];

	/**
	 * Emitted when Discord deletes multiple messages.
	 */
	[Events.MessageDeleteBulk]: [
		messages: Message[],
		channelId: Snowflake,
		messageIds: Snowflake[],
		guildId: Snowflake | null
	];

	/** Emitted when a user votes for a poll answer. */
	[Events.MessagePollVoteAdd]: [vote: MessagePollVote];

	/** Emitted when a user removes a vote from a poll answer. */
	[Events.MessagePollVoteRemove]: [vote: MessagePollVote];

	/** Emitted when a reaction is added to a message. */
	[Events.MessageReactionAdd]: [reaction: MessageReactionAdd];

	/** Emitted when a reaction is removed from a message. */
	[Events.MessageReactionRemove]: [reaction: MessageReaction];

	/** Emitted when every reaction is removed from a message. */
	[Events.MessageReactionRemoveAll]: [removal: MessageReactionRemoveAll];

	/** Emitted when every instance of one emoji is removed from a message. */
	[Events.MessageReactionRemoveEmoji]: [removal: MessageReactionRemoveEmoji];

	/** Emitted when Discord rate limits a client gateway opcode. */
	[Events.RateLimited]: [rateLimit: GatewayRateLimit];

	/** Emitted after the client resumes a gateway session. */
	[Events.Resumed]: [];

	/** Emitted when a user starts typing in a channel. */
	[Events.TypingStart]: [typing: TypingStart];

	/**
	 * Emitted when Discord updates a user's presence in a guild.
	 */
	[Events.PresenceUpdate]: [oldPresence: Presence | null, newPresence: Presence];

	/**
	 * Emitted when a user joins, leaves, or changes state in a voice channel.
	 */
	[Events.VoiceStateUpdate]: [oldVoiceState: VoiceState | null, newVoiceState: VoiceState];

	/** Emitted when a user sends an effect in a voice channel. */
	[Events.VoiceChannelEffectSend]: [effect: VoiceChannelEffect];

	/** Emitted when a voice channel's session start time changes. */
	[Events.VoiceChannelStartTimeUpdate]: [startTime: VoiceChannelStartTime];

	/** Emitted when a voice channel's status changes. */
	[Events.VoiceChannelStatusUpdate]: [status: VoiceChannelStatus];

	/** Emitted when Discord assigns a guild voice server. */
	[Events.VoiceServerUpdate]: [update: VoiceServerUpdate];

	/** Emitted when a guild channel's webhooks change. */
	[Events.WebhooksUpdate]: [guildId: Snowflake, channelId: Snowflake];
};

/**
 * Every event emitted by the client.
 *
 * @remarks Discord's raw payloads are available only through {@link Events.Raw}.
 * Named gateway events are exposed after Client has normalized their payloads.
 */
export type ClientEvents = ProcessedClientEvents;
