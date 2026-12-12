import type {
	GatewayAutoModerationActionExecutionDispatchData,
	GatewayChannelInfoDispatchData,
	GatewayInviteCreateDispatchData,
	GatewayMessagePollVoteDispatchData,
	GatewayMessageReactionAddDispatchData,
	GatewayMessageReactionRemoveAllDispatchData,
	GatewayMessageReactionRemoveDispatchData,
	GatewayMessageReactionRemoveEmojiDispatchData,
	GatewayRateLimitedDispatchData,
	GatewayThreadMembersUpdateDispatchData,
	GatewayTypingStartDispatchData,
	GatewayVoiceChannelEffectSendDispatchData,
	GatewayVoiceChannelStartTimeUpdateDispatchData,
	GatewayVoiceChannelStatusUpdateDispatchData,
	GatewayVoiceServerUpdateDispatchData
} from "@discordjs/core";

import type Client from "../../Client.js";
import { transformPartialApplication } from "../applications/index.js";
import { transformAutoModerationAction } from "../automoderation/index.js";
import { transformThreadMember } from "../channels/index.js";
import { transformEmoji } from "../emojis/index.js";
import type {
	AutoModerationActionExecution,
	ChannelInfo,
	CreatedInvite,
	GatewayRateLimit,
	MessagePollVote,
	MessageReaction,
	MessageReactionAdd,
	MessageReactionRemoveAll,
	MessageReactionRemoveEmoji,
	ThreadMembersUpdate,
	TypingStart,
	VoiceChannelEffect,
	VoiceChannelStartTime,
	VoiceChannelStatus,
	VoiceServerUpdate
} from "./EventStructures.js";

/**
 * Transforms an auto-moderation action execution.
 *
 * @param data The raw action execution.
 * @returns The normalized action execution.
 */
export function transformAutoModerationActionExecution(
	data: GatewayAutoModerationActionExecutionDispatchData
): AutoModerationActionExecution {
	return {
		guildId: data.guild_id,
		action: transformAutoModerationAction(data.action),
		ruleId: data.rule_id,
		ruleTriggerType: data.rule_trigger_type,
		userId: data.user_id,
		channelId: data.channel_id ?? null,
		messageId: data.message_id ?? null,
		alertSystemMessageId: data.alert_system_message_id ?? null,
		content: data.content,
		matchedKeyword: data.matched_keyword,
		matchedContent: data.matched_content
	};
}

/**
 * Transforms ephemeral guild channel information.
 *
 * @param client The client that received the information.
 * @param data The raw channel information.
 * @returns The normalized channel information.
 */
export function transformChannelInfo(
	client: Client,
	data: GatewayChannelInfoDispatchData
): ChannelInfo {
	return {
		guildId: data.guild_id,
		channels: data.channels.map(entry => {
			const voiceStartTimestamp =
				entry.voice_start_time === null || entry.voice_start_time === undefined
					? null
					: entry.voice_start_time * 1_000;

			return {
				channelId: entry.id,
				channel: client.state.channels.get(entry.id) ?? null,
				status: entry.status ?? null,
				voiceStartTimestamp,
				voiceStartedAt:
					voiceStartTimestamp === null ? null : new Date(voiceStartTimestamp)
			};
		})
	};
}

/**
 * Transforms a created invite.
 *
 * @param client The client that received the invite.
 * @param data The raw created invite.
 * @returns The normalized created invite.
 */
export function transformCreatedInvite(
	client: Client,
	data: GatewayInviteCreateDispatchData
): CreatedInvite {
	const createdTimestamp = Date.parse(data.created_at);
	const expiresTimestamp = data.expires_at ? Date.parse(data.expires_at) : null;
	const targetApplication = data.target_application?.id
		? transformPartialApplication(client, {
				...data.target_application,
				id: data.target_application.id
			})
		: null;

	return {
		code: data.code,
		channelId: data.channel_id,
		guildId: data.guild_id ?? null,
		inviter: data.inviter ? client.state.users.upsert(data.inviter.id, data.inviter) : null,
		maxAge: data.max_age,
		maxUses: data.max_uses,
		targetType: data.target_type ?? null,
		targetUser: data.target_user
			? client.state.users.upsert(data.target_user.id, data.target_user)
			: null,
		targetApplication,
		temporary: data.temporary,
		uses: data.uses,
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		expiresTimestamp,
		expiresAt: expiresTimestamp === null ? null : new Date(expiresTimestamp),
		roleIds: data.role_ids ?? []
	};
}

/**
 * Transforms a message poll vote change.
 *
 * @param data The raw poll vote change.
 * @returns The normalized poll vote change.
 */
export function transformMessagePollVote(
	data: GatewayMessagePollVoteDispatchData
): MessagePollVote {
	return {
		userId: data.user_id,
		channelId: data.channel_id,
		messageId: data.message_id,
		guildId: data.guild_id ?? null,
		answerId: data.answer_id
	};
}

/**
 * Transforms a message reaction change.
 *
 * @param client The client that received the reaction.
 * @param data The raw reaction change.
 * @returns The normalized reaction change.
 */
export function transformMessageReaction(
	client: Client,
	data: GatewayMessageReactionRemoveDispatchData
): MessageReaction {
	const guildId = data.guild_id ?? null;

	return {
		userId: data.user_id,
		channelId: data.channel_id,
		messageId: data.message_id,
		guildId,
		emoji: transformEmoji(client, data.emoji, guildId),
		burst: data.burst,
		type: data.type
	};
}

/**
 * Transforms a message reaction addition.
 *
 * @param client The client that received the reaction.
 * @param data The raw reaction addition.
 * @returns The normalized reaction addition.
 */
export function transformMessageReactionAdd(
	client: Client,
	data: GatewayMessageReactionAddDispatchData
): MessageReactionAdd {
	const reaction = transformMessageReaction(client, data);
	const member =
		data.member && data.guild_id
			? client.state.members.upsert(`${data.guild_id}:${data.member.user.id}`, {
					...data.member,
					guild_id: data.guild_id
				})
			: null;

	return {
		...reaction,
		member,
		messageAuthorId: data.message_author_id ?? null,
		burstColors: data.burst_colors ?? []
	};
}

/**
 * Transforms the removal of every reaction from a message.
 *
 * @param data The raw reaction removal.
 * @returns The normalized reaction removal.
 */
export function transformMessageReactionRemoveAll(
	data: GatewayMessageReactionRemoveAllDispatchData
): MessageReactionRemoveAll {
	return {
		channelId: data.channel_id,
		messageId: data.message_id,
		guildId: data.guild_id ?? null
	};
}

/**
 * Transforms the removal of one emoji from a message.
 *
 * @param client The client that received the removal.
 * @param data The raw emoji removal.
 * @returns The normalized emoji removal.
 */
export function transformMessageReactionRemoveEmoji(
	client: Client,
	data: GatewayMessageReactionRemoveEmojiDispatchData
): MessageReactionRemoveEmoji {
	const removal = transformMessageReactionRemoveAll(data);

	return {
		...removal,
		emoji: transformEmoji(client, data.emoji, removal.guildId)
	};
}

/**
 * Transforms a gateway opcode rate limit.
 *
 * @param data The raw rate limit.
 * @returns The normalized rate limit.
 */
export function transformGatewayRateLimit(data: GatewayRateLimitedDispatchData): GatewayRateLimit {
	return {
		opcode: data.opcode,
		retryAfter: data.retry_after * 1_000,
		guildId: data.meta.guild_id,
		nonce: data.meta.nonce ?? null
	};
}

/**
 * Transforms a thread-members update.
 *
 * @param client The client that received the update.
 * @param data The raw thread-members update.
 * @returns The normalized thread-members update.
 */
export function transformThreadMembersUpdate(
	client: Client,
	data: GatewayThreadMembersUpdateDispatchData
): ThreadMembersUpdate {
	return {
		threadId: data.id,
		guildId: data.guild_id,
		memberCount: data.member_count,
		addedMembers: (data.added_members ?? []).map(member =>
			transformThreadMember(member, client, data.guild_id)
		),
		removedMemberIds: data.removed_member_ids ?? []
	};
}

/**
 * Transforms a typing-start event.
 *
 * @param client The client that received the event.
 * @param data The raw typing-start event.
 * @returns The normalized typing-start event.
 */
export function transformTypingStart(
	client: Client,
	data: GatewayTypingStartDispatchData
): TypingStart {
	const guildId = data.guild_id ?? null;
	const startedTimestamp = data.timestamp * 1_000;
	const member =
		data.member && guildId
			? client.state.members.upsert(`${guildId}:${data.user_id}`, {
					...data.member,
					guild_id: guildId
				})
			: null;

	return {
		channelId: data.channel_id,
		guildId,
		userId: data.user_id,
		member,
		startedTimestamp,
		startedAt: new Date(startedTimestamp)
	};
}

/**
 * Transforms an effect sent in a voice channel.
 *
 * @param client The client that received the effect.
 * @param data The raw voice channel effect.
 * @returns The normalized voice channel effect.
 */
export function transformVoiceChannelEffect(
	client: Client,
	data: GatewayVoiceChannelEffectSendDispatchData
): VoiceChannelEffect {
	return {
		channelId: data.channel_id,
		guildId: data.guild_id,
		userId: data.user_id,
		emoji: data.emoji ? transformEmoji(client, data.emoji, data.guild_id) : null,
		animationType: data.animation_type ?? null,
		animationId: data.animation_id ?? null,
		soundId: data.sound_id ?? null,
		soundVolume: data.sound_volume ?? null
	};
}

/**
 * Transforms a voice channel start-time update.
 *
 * @param data The raw start-time update.
 * @returns The normalized start-time update.
 */
export function transformVoiceChannelStartTime(
	data: GatewayVoiceChannelStartTimeUpdateDispatchData
): VoiceChannelStartTime {
	const startTimestamp =
		data.voice_start_time === null || data.voice_start_time === undefined
			? null
			: data.voice_start_time * 1_000;

	return {
		channelId: data.id,
		guildId: data.guild_id,
		startTimestamp,
		startedAt: startTimestamp === null ? null : new Date(startTimestamp)
	};
}

/**
 * Transforms a voice channel status update.
 *
 * @param data The raw status update.
 * @returns The normalized status update.
 */
export function transformVoiceChannelStatus(
	data: GatewayVoiceChannelStatusUpdateDispatchData
): VoiceChannelStatus {
	return {
		channelId: data.id,
		guildId: data.guild_id,
		status: data.status
	};
}

/**
 * Transforms a guild voice-server update.
 *
 * @param data The raw voice-server update.
 * @returns The normalized voice-server update.
 */
export function transformVoiceServerUpdate(
	data: GatewayVoiceServerUpdateDispatchData
): VoiceServerUpdate {
	return {
		guildId: data.guild_id,
		endpoint: data.endpoint,
		token: data.token
	};
}
