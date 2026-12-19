import type {
	AutoModerationRuleTriggerType,
	GatewayOpcodes,
	InviteTargetType,
	ReactionType,
	Snowflake,
	VoiceChannelEffectSendAnimationType
} from "@discordjs/core";

import type { PartialApplication } from "../applications/index.js";
import type { AutoModerationAction } from "../automoderation/index.js";
import type { Channel, ThreadMember } from "../channels/index.js";
import type { Emoji } from "../emojis/index.js";
import type { Member } from "../guilds/index.js";
import type { User } from "../users/index.js";

/** An executed auto-moderation action. */
export type AutoModerationActionExecution = {
	/** The guild in which the action ran. */
	guildId: Snowflake;

	/** The action that Discord executed. */
	action: AutoModerationAction;

	/** The rule that caused the action. */
	ruleId: Snowflake;

	/** The trigger used by the rule. */
	ruleTriggerType: AutoModerationRuleTriggerType;

	/** The user whose content triggered the rule. */
	userId: Snowflake;

	/** The channel in which the rule was triggered. */
	channelId: Snowflake | null;

	/** The triggering message, when one exists. */
	messageId: Snowflake | null;

	/** The system alert message created by Discord. */
	alertSystemMessageId: Snowflake | null;

	/** The content that caused the action. */
	content: string;

	/** The keyword that matched the rule. */
	matchedKeyword: string | null;

	/** The content that matched the rule. */
	matchedContent: string | null;
};

/** Ephemeral information about a guild channel. */
export type ChannelInfoEntry = {
	/** The channel ID. */
	channelId: Snowflake;

	/** The retained channel, when available. */
	channel: Channel | null;

	/** The voice channel status. */
	status: string | null;

	/** The Unix timestamp in milliseconds at which the voice session started. */
	voiceStartTimestamp: number | null;

	/** The date at which the voice session started. */
	voiceStartedAt: Date | null;
};

/** Ephemeral information about channels in a guild. */
export type ChannelInfo = {
	/** The guild ID. */
	guildId: Snowflake;

	/** The channel information supplied by Discord. */
	channels: ChannelInfoEntry[];
};

/** An invite created in a guild or group direct message. */
export type CreatedInvite = {
	/** The invite code. */
	code: string;

	/** The channel for which the invite was created. */
	channelId: Snowflake;

	/** The guild containing the channel. */
	guildId: Snowflake | null;

	/** The user who created the invite. */
	inviter: User | null;

	/** The maximum invite lifetime in seconds. */
	maxAge: number;

	/** The maximum number of invite uses. */
	maxUses: number;

	/** The target type for a voice-channel invite. */
	targetType: InviteTargetType | null;

	/** The user targeted by the invite. */
	targetUser: User | null;

	/** The application targeted by the invite. */
	targetApplication: PartialApplication | null;

	/** Whether the invite grants temporary membership. */
	temporary: boolean;

	/** The number of times the invite has been used. */
	uses: number;

	/** The invite creation timestamp. */
	createdTimestamp: number;

	/** The invite creation date. */
	createdAt: Date;

	/** The invite expiration timestamp. */
	expiresTimestamp: number | null;

	/** The invite expiration date. */
	expiresAt: Date | null;

	/** Roles granted when the invite is accepted. */
	roleIds: Snowflake[];
};

/** A vote on a message poll answer. */
export type MessagePollVote = {
	/** The user who changed their vote. */
	userId: Snowflake;

	/** The channel containing the message. */
	channelId: Snowflake;

	/** The message containing the poll. */
	messageId: Snowflake;

	/** The guild containing the message. */
	guildId: Snowflake | null;

	/** The answer whose vote changed. */
	answerId: number;
};

/** A reaction added to or removed from a message. */
export type MessageReaction = {
	/** The user who changed the reaction. */
	userId: Snowflake;

	/** The channel containing the message. */
	channelId: Snowflake;

	/** The message whose reaction changed. */
	messageId: Snowflake;

	/** The guild containing the message. */
	guildId: Snowflake | null;

	/** The reaction emoji. */
	emoji: Emoji;

	/** Whether the reaction is a burst reaction. */
	burst: boolean;

	/** The reaction type. */
	type: ReactionType;
};

/** A reaction added to a message. */
export type MessageReactionAdd = MessageReaction & {
	/** The member who added the reaction, when sent for a guild message. */
	member: Member | null;

	/** The author of the reacted-to message, when Discord supplies it. */
	messageAuthorId: Snowflake | null;

	/** The colors used by a burst reaction. */
	burstColors: string[];
};

/** A removal of every reaction from a message. */
export type MessageReactionRemoveAll = {
	/** The channel containing the message. */
	channelId: Snowflake;

	/** The message whose reactions were removed. */
	messageId: Snowflake;

	/** The guild containing the message. */
	guildId: Snowflake | null;
};

/** A removal of every instance of one emoji from a message. */
export type MessageReactionRemoveEmoji = MessageReactionRemoveAll & {
	/** The emoji that was removed. */
	emoji: Emoji;
};

/** A gateway opcode rate limit reported by Discord. */
export type GatewayRateLimit = {
	/** The opcode that was rate limited. */
	opcode: GatewayOpcodes;

	/** The delay in milliseconds before another request may be sent. */
	retryAfter: number;

	/** The guild targeted by the rate-limited request. */
	guildId: Snowflake;

	/** The request nonce, when one was supplied. */
	nonce: string | null;
};

/** Changes to the users participating in a thread. */
export type ThreadMembersUpdate = {
	/** The thread ID. */
	threadId: Snowflake;

	/** The guild containing the thread. */
	guildId: Snowflake;

	/** The approximate number of members in the thread. */
	memberCount: number;

	/** Members added to the thread. */
	addedMembers: ThreadMember[];

	/** User IDs removed from the thread. */
	removedMemberIds: Snowflake[];
};

/** A user beginning to type in a channel. */
export type TypingStart = {
	/** The channel in which the user started typing. */
	channelId: Snowflake;

	/** The guild containing the channel. */
	guildId: Snowflake | null;

	/** The user who started typing. */
	userId: Snowflake;

	/** The member who started typing, when sent for a guild. */
	member: Member | null;

	/** The Unix timestamp in milliseconds at which typing started. */
	startedTimestamp: number;

	/** The date at which typing started. */
	startedAt: Date;
};

/** An effect sent in a voice channel. */
export type VoiceChannelEffect = {
	/** The channel in which the effect was sent. */
	channelId: Snowflake;

	/** The guild containing the channel. */
	guildId: Snowflake;

	/** The user who sent the effect. */
	userId: Snowflake;

	/** The emoji used by the effect. */
	emoji: Emoji | null;

	/** The effect animation type. */
	animationType: VoiceChannelEffectSendAnimationType | null;

	/** The effect animation ID. */
	animationId: number | null;

	/** The soundboard sound ID. */
	soundId: Snowflake | number | null;

	/** The soundboard volume from zero to one. */
	soundVolume: number | null;
};

/** A voice channel's session start time. */
export type VoiceChannelStartTime = {
	/** The channel ID. */
	channelId: Snowflake;

	/** The guild containing the channel. */
	guildId: Snowflake;

	/** The Unix timestamp in milliseconds at which the session started. */
	startTimestamp: number | null;

	/** The date at which the session started. */
	startedAt: Date | null;
};

/** A voice channel's status. */
export type VoiceChannelStatus = {
	/** The channel ID. */
	channelId: Snowflake;

	/** The guild containing the channel. */
	guildId: Snowflake;

	/** The new channel status. */
	status: string | null;
};

/** Connection information for a guild voice server. */
export type VoiceServerUpdate = {
	/** The guild whose voice server changed. */
	guildId: Snowflake;

	/** The voice server endpoint. */
	endpoint: string | null;

	/** The token used to authenticate with the voice server. */
	token: string;
};
