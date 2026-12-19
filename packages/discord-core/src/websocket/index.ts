import { GatewayDispatchEvents, type GatewayDispatchPayload } from "@discordjs/core";

import type Client from "../Client.js";

import Ready from "./Ready.js";
import GuildRoleUpdate from "./GuildRoleUpdate.js";
import GuildRoleCreate from "./GuildRoleCreate.js";
import GuildRoleDelete from "./GuildRoleDelete.js";
import GuildCreate from "./GuildCreate.js";
import GuildDelete from "./GuildDelete.js";
import GuildUpdate from "./GuildUpdate.js";
import GuildMemberAdd from "./GuildMemberAdd.js";
import GuildMemberRemove from "./GuildMemberRemove.js";
import GuildMemberUpdate from "./GuildMemberUpdate.js";
import InteractionCreate from "./InteractionCreate.js";
import MessageCreate from "./MessageCreate.js";
import MessageUpdate from "./MessageUpdate.js";
import MessageDelete from "./MessageDelete.js";
import MessageDeleteBulk from "./MessageDeleteBulk.js";
import PresenceUpdate from "./PresenceUpdate.js";
import VoiceStateUpdate from "./VoiceStateUpdate.js";
import ChannelCreate from "./ChannelCreate.js";
import ChannelUpdate from "./ChannelUpdate.js";
import ChannelDelete from "./ChannelDelete.js";
import ChannelPinsUpdate from "./ChannelPinsUpdate.js";
import ThreadCreate from "./ThreadCreate.js";
import ThreadUpdate from "./ThreadUpdate.js";
import ThreadDelete from "./ThreadDelete.js";
import ThreadListSync from "./ThreadListSync.js";
import GuildMembersChunk from "./GuildMembersChunk.js";
import UserUpdate from "./UserUpdate.js";
import {
	transformAuditLogEntry,
	transformAutoModerationActionExecution,
	transformAutoModerationRule,
	transformBan,
	transformChannelInfo,
	transformCreatedInvite,
	transformEntitlement,
	transformGatewayRateLimit,
	transformGuildApplicationCommandPermissions,
	transformGuildScheduledEvent,
	transformIntegration,
	transformMessagePollVote,
	transformMessageReaction,
	transformMessageReactionAdd,
	transformMessageReactionRemoveAll,
	transformMessageReactionRemoveEmoji,
	transformSoundboardSound,
	transformStageInstance,
	transformSticker,
	transformSubscription,
	transformThreadMember,
	transformThreadMembersUpdate,
	transformTypingStart,
	transformVoiceChannelEffect,
	transformVoiceChannelStartTime,
	transformVoiceChannelStatus,
	transformVoiceServerUpdate
} from "../structures/index.js";
import { transformEmoji } from "../structures/emojis/index.js";
import { Events } from "../Events.js";

// Precise type — used only for building the object literal,
// so each handler is checked against its own event's payload.

/**
 * Maps gateway dispatch event names to strongly typed handlers.
 */
export type GatewayEventHandlersMap = {
	[K in GatewayDispatchEvents]: (
		data: Extract<GatewayDispatchPayload, { t: K }>["d"],
		client: Client
	) => unknown;
};

const GatewayEventHandlers = {
	[GatewayDispatchEvents.Ready]: (data, client) => Ready(data, client),
	[GatewayDispatchEvents.Resumed]: (_data, client) => client.emit(Events.Resumed),
	[GatewayDispatchEvents.GuildRoleUpdate]: (data, client) => GuildRoleUpdate(data, client),
	[GatewayDispatchEvents.GuildRoleCreate]: (data, client) => GuildRoleCreate(data, client),
	[GatewayDispatchEvents.GuildRoleDelete]: (data, client) => GuildRoleDelete(data, client),
	[GatewayDispatchEvents.GuildCreate]: (data, client) => GuildCreate(data, client),
	[GatewayDispatchEvents.GuildDelete]: (data, client) => GuildDelete(data, client),
	[GatewayDispatchEvents.GuildUpdate]: (data, client) => GuildUpdate(data, client),
	[GatewayDispatchEvents.GuildMemberAdd]: (data, client) => GuildMemberAdd(data, client),
	[GatewayDispatchEvents.GuildMemberRemove]: (data, client) => GuildMemberRemove(data, client),
	[GatewayDispatchEvents.GuildMemberUpdate]: (data, client) => GuildMemberUpdate(data, client),
	[GatewayDispatchEvents.InteractionCreate]: (data, client) => InteractionCreate(data, client),
	[GatewayDispatchEvents.MessageCreate]: (data, client) => MessageCreate(data, client),
	[GatewayDispatchEvents.MessageUpdate]: (data, client) => MessageUpdate(data, client),
	[GatewayDispatchEvents.MessageDelete]: (data, client) => MessageDelete(data, client),
	[GatewayDispatchEvents.MessageDeleteBulk]: (data, client) => MessageDeleteBulk(data, client),
	[GatewayDispatchEvents.PresenceUpdate]: (data, client) => PresenceUpdate(data, client),
	[GatewayDispatchEvents.VoiceStateUpdate]: (data, client) => VoiceStateUpdate(data, client),
	[GatewayDispatchEvents.ChannelCreate]: (data, client) => ChannelCreate(data, client),
	[GatewayDispatchEvents.ChannelUpdate]: (data, client) => ChannelUpdate(data, client),
	[GatewayDispatchEvents.ChannelDelete]: (data, client) => ChannelDelete(data, client),
	[GatewayDispatchEvents.ChannelPinsUpdate]: (data, client) => ChannelPinsUpdate(data, client),
	[GatewayDispatchEvents.ChannelInfo]: (data, client) =>
		client.emit(Events.ChannelInfo, transformChannelInfo(client, data)),
	[GatewayDispatchEvents.ThreadCreate]: (data, client) => ThreadCreate(data, client),
	[GatewayDispatchEvents.ThreadUpdate]: (data, client) => ThreadUpdate(data, client),
	[GatewayDispatchEvents.ThreadDelete]: (data, client) => ThreadDelete(data, client),
	[GatewayDispatchEvents.ThreadListSync]: (data, client) => ThreadListSync(data, client),
	[GatewayDispatchEvents.ThreadMembersUpdate]: (data, client) =>
		client.emit(Events.ThreadMembersUpdate, transformThreadMembersUpdate(client, data)),
	[GatewayDispatchEvents.ThreadMemberUpdate]: (data, client) =>
		client.emit(
			Events.ThreadMemberUpdate,
			transformThreadMember(data, client, data.guild_id),
			data.guild_id
		),
	[GatewayDispatchEvents.GuildMembersChunk]: (data, client) => GuildMembersChunk(data, client),
	[GatewayDispatchEvents.UserUpdate]: (data, client) => UserUpdate(data, client),
	[GatewayDispatchEvents.ApplicationCommandPermissionsUpdate]: (data, client) =>
		client.emit(
			Events.ApplicationCommandPermissionsUpdate,
			transformGuildApplicationCommandPermissions(data)
		),
	[GatewayDispatchEvents.AutoModerationRuleCreate]: (data, client) =>
		client.emit(Events.AutoModerationRuleCreate, transformAutoModerationRule(data)),
	[GatewayDispatchEvents.AutoModerationRuleUpdate]: (data, client) =>
		client.emit(Events.AutoModerationRuleUpdate, transformAutoModerationRule(data)),
	[GatewayDispatchEvents.AutoModerationRuleDelete]: (data, client) =>
		client.emit(Events.AutoModerationRuleDelete, transformAutoModerationRule(data)),
	[GatewayDispatchEvents.AutoModerationActionExecution]: (data, client) =>
		client.emit(
			Events.AutoModerationActionExecution,
			transformAutoModerationActionExecution(data)
		),
	[GatewayDispatchEvents.EntitlementCreate]: (data, client) =>
		client.emit(Events.EntitlementCreate, transformEntitlement(data)),
	[GatewayDispatchEvents.EntitlementUpdate]: (data, client) =>
		client.emit(Events.EntitlementUpdate, transformEntitlement(data)),
	[GatewayDispatchEvents.EntitlementDelete]: (data, client) =>
		client.emit(Events.EntitlementDelete, transformEntitlement(data)),
	[GatewayDispatchEvents.GuildAuditLogEntryCreate]: (data, client) => {
		const entry = transformAuditLogEntry(data, data.guild_id);
		client.state.auditLogEntries.set(entry.id, entry);

		return client.emit(Events.GuildAuditLogEntryCreate, entry);
	},
	[GatewayDispatchEvents.GuildBanAdd]: (data, client) =>
		client.emit(
			Events.GuildBanAdd,
			transformBan(client, { reason: null, user: data.user }),
			data.guild_id
		),
	[GatewayDispatchEvents.GuildBanRemove]: (data, client) =>
		client.emit(
			Events.GuildBanRemove,
			client.state.users.upsert(data.user.id, data.user),
			data.guild_id
		),
	[GatewayDispatchEvents.GuildEmojisUpdate]: (data, client) => {
		const emojis = data.emojis.map(emoji => transformEmoji(client, emoji, data.guild_id));
		const guild = client.state.guilds.peek(data.guild_id);
		if (guild) guild.emojis = emojis;
		return client.emit(Events.GuildEmojisUpdate, data.guild_id, emojis);
	},
	[GatewayDispatchEvents.GuildIntegrationsUpdate]: (data, client) =>
		client.emit(Events.GuildIntegrationsUpdate, data.guild_id),
	[GatewayDispatchEvents.GuildScheduledEventCreate]: (data, client) =>
		client.emit(Events.GuildScheduledEventCreate, transformGuildScheduledEvent(client, data)),
	[GatewayDispatchEvents.GuildScheduledEventUpdate]: (data, client) =>
		client.emit(Events.GuildScheduledEventUpdate, transformGuildScheduledEvent(client, data)),
	[GatewayDispatchEvents.GuildScheduledEventDelete]: (data, client) =>
		client.emit(Events.GuildScheduledEventDelete, transformGuildScheduledEvent(client, data)),
	[GatewayDispatchEvents.GuildScheduledEventUserAdd]: (data, client) =>
		client.emit(
			Events.GuildScheduledEventUserAdd,
			data.guild_scheduled_event_id,
			data.user_id,
			data.guild_id
		),
	[GatewayDispatchEvents.GuildScheduledEventUserRemove]: (data, client) =>
		client.emit(
			Events.GuildScheduledEventUserRemove,
			data.guild_scheduled_event_id,
			data.user_id,
			data.guild_id
		),
	[GatewayDispatchEvents.GuildSoundboardSoundsUpdate]: (data, client) =>
		client.emit(
			Events.GuildSoundboardSoundsUpdate,
			data.guild_id,
			data.soundboard_sounds.map(sound => transformSoundboardSound(client, sound))
		),
	[GatewayDispatchEvents.GuildSoundboardSoundCreate]: (data, client) =>
		client.emit(Events.GuildSoundboardSoundCreate, transformSoundboardSound(client, data)),
	[GatewayDispatchEvents.GuildSoundboardSoundUpdate]: (data, client) =>
		client.emit(Events.GuildSoundboardSoundUpdate, transformSoundboardSound(client, data)),
	[GatewayDispatchEvents.GuildSoundboardSoundDelete]: (data, client) =>
		client.emit(Events.GuildSoundboardSoundDelete, data.guild_id, data.sound_id),
	[GatewayDispatchEvents.GuildStickersUpdate]: (data, client) => {
		const stickers = data.stickers.map(sticker => transformSticker(client, sticker));
		const guild = client.state.guilds.peek(data.guild_id);
		if (guild) guild.stickers = stickers;
		return client.emit(Events.GuildStickersUpdate, data.guild_id, stickers);
	},
	[GatewayDispatchEvents.IntegrationCreate]: (data, client) =>
		client.emit(Events.IntegrationCreate, transformIntegration(client, data)),
	[GatewayDispatchEvents.IntegrationUpdate]: (data, client) =>
		client.emit(Events.IntegrationUpdate, transformIntegration(client, data)),
	[GatewayDispatchEvents.IntegrationDelete]: (data, client) =>
		client.emit(
			Events.IntegrationDelete,
			data.id,
			data.guild_id,
			data.application_id ?? null
		),
	[GatewayDispatchEvents.InviteCreate]: (data, client) =>
		client.emit(Events.InviteCreate, transformCreatedInvite(client, data)),
	[GatewayDispatchEvents.InviteDelete]: (data, client) =>
		client.emit(Events.InviteDelete, data.code, data.channel_id, data.guild_id ?? null),
	[GatewayDispatchEvents.MessagePollVoteAdd]: (data, client) =>
		client.emit(Events.MessagePollVoteAdd, transformMessagePollVote(data)),
	[GatewayDispatchEvents.MessagePollVoteRemove]: (data, client) =>
		client.emit(Events.MessagePollVoteRemove, transformMessagePollVote(data)),
	[GatewayDispatchEvents.MessageReactionAdd]: (data, client) =>
		client.emit(Events.MessageReactionAdd, transformMessageReactionAdd(client, data)),
	[GatewayDispatchEvents.MessageReactionRemove]: (data, client) =>
		client.emit(Events.MessageReactionRemove, transformMessageReaction(client, data)),
	[GatewayDispatchEvents.MessageReactionRemoveAll]: (data, client) =>
		client.emit(Events.MessageReactionRemoveAll, transformMessageReactionRemoveAll(data)),
	[GatewayDispatchEvents.MessageReactionRemoveEmoji]: (data, client) =>
		client.emit(
			Events.MessageReactionRemoveEmoji,
			transformMessageReactionRemoveEmoji(client, data)
		),
	[GatewayDispatchEvents.RateLimited]: (data, client) =>
		client.emit(Events.RateLimited, transformGatewayRateLimit(data)),
	[GatewayDispatchEvents.StageInstanceCreate]: (data, client) =>
		client.emit(Events.StageInstanceCreate, transformStageInstance(data)),
	[GatewayDispatchEvents.StageInstanceUpdate]: (data, client) =>
		client.emit(Events.StageInstanceUpdate, transformStageInstance(data)),
	[GatewayDispatchEvents.StageInstanceDelete]: (data, client) =>
		client.emit(Events.StageInstanceDelete, transformStageInstance(data)),
	[GatewayDispatchEvents.SubscriptionCreate]: (data, client) =>
		client.emit(Events.SubscriptionCreate, transformSubscription(data)),
	[GatewayDispatchEvents.SubscriptionUpdate]: (data, client) =>
		client.emit(Events.SubscriptionUpdate, transformSubscription(data)),
	[GatewayDispatchEvents.SubscriptionDelete]: (data, client) =>
		client.emit(Events.SubscriptionDelete, transformSubscription(data)),
	[GatewayDispatchEvents.SoundboardSounds]: (data, client) =>
		client.emit(
			Events.SoundboardSounds,
			data.guild_id,
			data.soundboard_sounds.map(sound => transformSoundboardSound(client, sound))
		),
	[GatewayDispatchEvents.TypingStart]: (data, client) =>
		client.emit(Events.TypingStart, transformTypingStart(client, data)),
	[GatewayDispatchEvents.VoiceChannelEffectSend]: (data, client) =>
		client.emit(Events.VoiceChannelEffectSend, transformVoiceChannelEffect(client, data)),
	[GatewayDispatchEvents.VoiceChannelStartTimeUpdate]: (data, client) =>
		client.emit(Events.VoiceChannelStartTimeUpdate, transformVoiceChannelStartTime(data)),
	[GatewayDispatchEvents.VoiceChannelStatusUpdate]: (data, client) =>
		client.emit(Events.VoiceChannelStatusUpdate, transformVoiceChannelStatus(data)),
	[GatewayDispatchEvents.VoiceServerUpdate]: (data, client) =>
		client.emit(Events.VoiceServerUpdate, transformVoiceServerUpdate(data)),
	[GatewayDispatchEvents.WebhooksUpdate]: (data, client) =>
		client.emit(Events.WebhooksUpdate, data.guild_id, data.channel_id)
} satisfies GatewayEventHandlersMap;

// Loose type — used only for dynamic lookups at runtime.

/**
 * A gateway dispatch handler used for runtime event lookup.
 */
export type AnyGatewayEventHandler = (data: unknown, client: Client) => unknown;

export const WebsocketEventHandlers = GatewayEventHandlers as Record<
	GatewayDispatchEvents,
	AnyGatewayEventHandler | undefined
>;
