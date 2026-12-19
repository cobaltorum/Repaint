import {
	ChannelType,
	type APIChannel,
	type ForumLayoutType,
	type Snowflake,
	type SortOrderType,
	type ThreadAutoArchiveDuration,
	type ThreadChannelType,
	type VideoQualityMode
} from "@discordjs/core";
import type { ImageURLOptions } from "@discordjs/rest";

import type { ChannelFlagsBitField, PermissionsBitField } from "../bitfields/index.js";
import type { User } from "../users/index.js";
import type {
	ForumDefaultReactionEmoji,
	ForumTag,
	PermissionOverwrite,
	ThreadMember,
	ThreadMetadata
} from "./Components.js";
import type { PermissionTarget } from "./Permissions.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * Discord channel types that can contain messages.
 */
export const TextBasedChannelTypes: ReadonlySet<ChannelType> = new Set([
	ChannelType.GuildText,
	ChannelType.DM,
	ChannelType.GuildVoice,
	ChannelType.GroupDM,
	ChannelType.GuildAnnouncement,
	ChannelType.AnnouncementThread,
	ChannelType.PublicThread,
	ChannelType.PrivateThread,
	ChannelType.GuildStageVoice
]);

/**
 * Discord channel types represented by Client's complete guild-channel variants.
 */
export const GuildBasedChannelTypes: ReadonlySet<ChannelType> = new Set([
	ChannelType.GuildText,
	ChannelType.GuildVoice,
	ChannelType.GuildCategory,
	ChannelType.GuildAnnouncement,
	ChannelType.AnnouncementThread,
	ChannelType.PublicThread,
	ChannelType.PrivateThread,
	ChannelType.GuildStageVoice,
	ChannelType.GuildForum,
	ChannelType.GuildMedia
]);

/**
 * A channel payload whose ID and type are the only required fields.
 */
export type PartialChannelPayload = Pick<APIChannel, "id" | "type"> &
	Partial<APIChannel> & {
		/**
		 * The guild ID when context supplies it outside the API channel union.
		 */
		guild_id?: Snowflake;

		/**
		 * The parent channel ID when context supplies it outside the API channel union.
		 */
		parent_id?: Snowflake | null;
	};

/**
 * Fields shared by all transformed Discord channels.
 */
export type BaseChannel<Type extends ChannelType = ChannelType> = SerializableStructure & {
	/**
	 * The channel ID.
	 */
	id: Snowflake;

	/**
	 * The channel type.
	 */
	type: Type;

	/**
	 * Channel flags represented as a bigint.
	 */
	flags: ChannelFlagsBitField;

	/**
	 * The timestamp encoded in the channel ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the channel ID.
	 */
	createdAt: Date;

	/**
	 * The URL that opens this channel in Discord.
	 */
	readonly url: string;

	/**
	 * @returns Whether this is a direct-message channel.
	 */
	isDMBased(): this is DMChannel | GroupDMChannel;

	/**
	 * @returns Whether this channel belongs to a guild.
	 */
	isGuildBased(): this is GuildChannel;

	/**
	 * @returns Whether users can send messages in this channel.
	 */
	isTextBased(): this is TextBasedChannel;

	/**
	 * @returns Whether this is a voice or stage channel.
	 */
	isVoiceBased(): this is VoiceChannel | StageChannel;

	/**
	 * @returns Whether this is a thread.
	 */
	isThread(): this is ThreadChannel;

	/**
	 * @returns Whether this channel contains threads instead of messages.
	 */
	isThreadOnly(): this is ForumChannel | MediaChannel;

	/**
	 * @returns Whether this is a category channel.
	 */
	isCategory(): this is CategoryChannel;

	/**
	 * Formats the channel as a Discord mention.
	 *
	 * @returns A mention for the channel.
	 */
	toString(): string;
};

/**
 * Fields shared by transformed guild channels.
 */
export type GuildChannelFields = {
	/**
	 * The guild ID.
	 */
	guildId: Snowflake;

	/**
	 * The parent category ID.
	 */
	parentId: Snowflake | null;

	/**
	 * Resolves a member or role's effective permissions in this channel.
	 *
	 * @param target The member or role whose permissions should be resolved.
	 * @returns The target's effective channel permissions.
	 * @throws When this is a thread whose parent channel is not retained.
	 */
	permissionsFor(target: PermissionTarget): PermissionsBitField;
};

/**
 * Fields shared by guild channels that support permission overwrites.
 */
export type PositionedGuildChannelFields = GuildChannelFields & {
	/**
	 * The channel name.
	 */
	name: string;

	/**
	 * The channel position in its guild.
	 */
	position: number;

	/**
	 * Permission overwrites keyed by role or user ID.
	 */
	permissionOverwrites: Map<Snowflake, PermissionOverwrite>;

	/**
	 * Whether the channel contains age-restricted content.
	 */
	nsfw: boolean;
};

/**
 * Fields shared by guild text and announcement channels.
 */
export type GuildTextChannelFields = PositionedGuildChannelFields & {
	/**
	 * The channel topic.
	 */
	topic: string | null;

	/**
	 * The ID of the latest message.
	 */
	lastMessageId: Snowflake | null;

	/**
	 * The timestamp of the latest pin action.
	 */
	lastPinTimestamp: string | null;

	/**
	 * The per-user message rate limit in seconds.
	 */
	rateLimitPerUser: number;

	/**
	 * The rate limit copied to new threads.
	 */
	defaultThreadRateLimitPerUser: number;

	/**
	 * The auto-archive duration copied to new threads.
	 */
	defaultThreadAutoArchiveDuration: ThreadAutoArchiveDuration | null;
};

/**
 * A transformed guild text channel.
 */
export type TextChannel = BaseChannel<ChannelType.GuildText> & GuildTextChannelFields;

/**
 * A transformed guild announcement channel.
 */
export type AnnouncementChannel = BaseChannel<ChannelType.GuildAnnouncement> &
	GuildTextChannelFields;

/**
 * A transformed guild category.
 */
export type CategoryChannel = BaseChannel<ChannelType.GuildCategory> & PositionedGuildChannelFields;

/**
 * Fields shared by voice and stage channels.
 */
export type VoiceChannelFields = PositionedGuildChannelFields & {
	/**
	 * The maximum number of connected users.
	 */
	userLimit: number;

	/**
	 * The audio bitrate in bits per second.
	 */
	bitrate: number | null;

	/**
	 * The ID of the latest message.
	 */
	lastMessageId: Snowflake | null;

	/**
	 * The per-user message rate limit in seconds.
	 */
	rateLimitPerUser: number;

	/**
	 * The RTC region selected for the channel.
	 */
	rtcRegion: string | null;

	/**
	 * The channel's video quality mode.
	 */
	videoQualityMode: VideoQualityMode;
};

/**
 * A transformed guild voice channel.
 */
export type VoiceChannel = BaseChannel<ChannelType.GuildVoice> & VoiceChannelFields;

/**
 * A transformed guild stage channel.
 */
export type StageChannel = BaseChannel<ChannelType.GuildStageVoice> & VoiceChannelFields;

/**
 * Fields shared by forum and media channels.
 */
export type ThreadOnlyChannelFields = PositionedGuildChannelFields & {
	/**
	 * The channel topic.
	 */
	topic: string | null;

	/**
	 * The per-user thread creation rate limit in seconds.
	 */
	rateLimitPerUser: number;

	/**
	 * The rate limit copied to new threads.
	 */
	defaultThreadRateLimitPerUser: number;

	/**
	 * Tags available to threads in the channel.
	 */
	availableTags: ForumTag[];

	/**
	 * The auto-archive duration copied to new threads.
	 */
	defaultThreadAutoArchiveDuration: ThreadAutoArchiveDuration | null;

	/**
	 * The reaction added to new thread starter messages.
	 */
	defaultReactionEmoji: ForumDefaultReactionEmoji | null;

	/**
	 * The default thread sort order.
	 */
	defaultSortOrder: SortOrderType | null;

	/**
	 * The ID of the latest thread.
	 */
	lastMessageId: Snowflake | null;

	/**
	 * The timestamp of the latest pin action.
	 */
	lastPinTimestamp: string | null;
};

/**
 * A transformed guild forum channel.
 */
export type ForumChannel = BaseChannel<ChannelType.GuildForum> &
	ThreadOnlyChannelFields & {
		/**
		 * The layout used to display threads.
		 */
		defaultForumLayout: ForumLayoutType;
	};

/**
 * A transformed guild media channel.
 */
export type MediaChannel = BaseChannel<ChannelType.GuildMedia> & ThreadOnlyChannelFields;

/**
 * A transformed one-to-one direct-message channel.
 */
export type DMChannel = BaseChannel<ChannelType.DM> & {
	/**
	 * The channel name when Discord supplies one.
	 */
	name: string | null;

	/**
	 * The recipient ID.
	 */
	recipientId: Snowflake | null;

	/**
	 * The transformed recipient.
	 */
	recipient: User | null;

	/**
	 * The ID of the latest message.
	 */
	lastMessageId: Snowflake | null;

	/**
	 * The timestamp of the latest pin action.
	 */
	lastPinTimestamp: string | null;
};

/**
 * A transformed group direct-message channel.
 */
export type GroupDMChannel = BaseChannel<ChannelType.GroupDM> & {
	/**
	 * The channel name.
	 */
	name: string | null;

	/**
	 * The channel owner ID.
	 */
	ownerId: Snowflake | null;

	/**
	 * The application that created the channel.
	 */
	applicationId: Snowflake | null;

	/**
	 * The ID of the latest message.
	 */
	lastMessageId: Snowflake | null;

	/**
	 * The timestamp of the latest pin action.
	 */
	lastPinTimestamp: string | null;

	/**
	 * Whether an application manages the channel.
	 */
	managed: boolean;

	/**
	 * The channel icon hash.
	 */
	icon: string | null;

	/**
	 * IDs of users in the channel.
	 */
	recipientIds: Snowflake[];

	/**
	 * Creates the channel icon URL.
	 *
	 * @param options CDN image options.
	 * @returns The icon URL, or `null` when the channel has no icon.
	 */
	iconURL(options?: ImageURLOptions): string | null;
};

/**
 * The partial group DM name used by Discord's API channel model.
 */
export type PartialGroupDMChannel = GroupDMChannel;

/**
 * A transformed thread channel.
 */
export type ThreadChannel = BaseChannel<ThreadChannelType> &
	GuildChannelFields & {
		/**
		 * The guild ID.
		 */
		guildId: Snowflake;

		/**
		 * The parent text, announcement, forum, or media channel ID.
		 */
		parentId: Snowflake;

		/**
		 * The thread name.
		 */
		name: string;

		/**
		 * The ID of the thread owner.
		 */
		ownerId: Snowflake | null;

		/**
		 * The per-user message rate limit in seconds.
		 */
		rateLimitPerUser: number | null;

		/**
		 * The total number of messages sent in the thread.
		 */
		totalMessagesSent: number | null;

		/**
		 * IDs of forum or media tags applied to the thread.
		 */
		appliedTagIds: Snowflake[];

		/**
		 * The ID of the latest message.
		 */
		lastMessageId: Snowflake | null;

		/**
		 * The timestamp of the latest pin action.
		 */
		lastPinTimestamp: string | null;

		/**
		 * The current user's membership record.
		 */
		member: ThreadMember | null;

		/**
		 * Discord's approximate member count.
		 */
		memberCount: number;

		/**
		 * Discord's approximate message count.
		 */
		messageCount: number;

		/**
		 * Metadata controlling the thread's archive state.
		 */
		threadMetadata: ThreadMetadata | null;

		/**
		 * Whether Discord has archived the thread.
		 */
		archived: boolean;

		/**
		 * The timestamp of the latest archive status change.
		 */
		archiveTimestamp: string | null;

		/**
		 * The date of the latest archive status change.
		 */
		archivedAt: Date | null;

		/**
		 * The thread's auto-archive duration in minutes.
		 */
		autoArchiveDuration: ThreadAutoArchiveDuration | null;
	};

/**
 * A fallback object for channel variants without a dedicated transformer.
 */
export type PartialChannel = BaseChannel & {
	/**
	 * The channel name when Discord supplies one.
	 */
	name: string | null;

	/**
	 * The guild ID when Discord supplies one.
	 */
	guildId: Snowflake | null;

	/**
	 * The parent channel ID when Discord supplies one.
	 */
	parentId: Snowflake | null;
};

/**
 * A followed announcement channel returned by Discord's follow endpoint.
 */
export type FollowedChannel = {
	/**
	 * The destination channel ID.
	 */
	channelId: Snowflake;

	/**
	 * The webhook ID created by Discord.
	 */
	webhookId: Snowflake;
};

/**
 * Guild channel variants with dedicated transformers.
 */
export type GuildChannel =
	| TextChannel
	| AnnouncementChannel
	| CategoryChannel
	| VoiceChannel
	| StageChannel
	| ForumChannel
	| MediaChannel
	| ThreadChannel;

/**
 * Channel variants that can contain messages.
 */
export type TextBasedChannel =
	| TextChannel
	| AnnouncementChannel
	| VoiceChannel
	| StageChannel
	| DMChannel
	| GroupDMChannel
	| ThreadChannel;

/**
 * Any transformed Discord channel.
 */
export type Channel = GuildChannel | DMChannel | GroupDMChannel | PartialChannel;

/** The JSON-safe representation returned by {@link Channel.toJSON}. */
export type ChannelJSON = SerializedStructure<Channel>;
