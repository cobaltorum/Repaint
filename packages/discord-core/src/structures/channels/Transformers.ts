import {
	ChannelType,
	VideoQualityMode,
	type APIChannel,
	type APIChannelBase,
	type APIDMChannel,
	type APIFollowedChannel,
	type APIGroupDMChannel,
	type APIGuildCategoryChannel,
	type APIGuildForumChannel,
	type APIGuildMediaChannel,
	type APIGuildStageVoiceChannel,
	type APIGuildTextChannel,
	type APIGuildVoiceChannel,
	type APINewsChannel,
	type APIThreadChannel,
	type Snowflake,
	type ThreadChannelType
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";

import type Client from "../../Client.js";
import {
	ChannelFlagsBitField,
	PermissionsBitField,
	ThreadMemberFlagsBitField
} from "../bitfields/index.js";
import { memberFromJSON, type MemberJSON } from "../guilds/index.js";
import { transformUser, userFromJSON, type UserJSON } from "../users/index.js";
import { GuildBasedChannelTypes, TextBasedChannelTypes } from "./Channels.js";
import type {
	AnnouncementChannel,
	BaseChannel,
	CategoryChannel,
	Channel,
	ChannelJSON,
	DMChannel,
	FollowedChannel,
	ForumChannel,
	GroupDMChannel,
	GuildChannel,
	MediaChannel,
	PartialChannel,
	PartialChannelPayload,
	PositionedGuildChannelFields,
	StageChannel,
	TextChannel,
	ThreadChannel,
	ThreadOnlyChannelFields,
	VoiceChannel,
	VoiceChannelFields
} from "./Channels.js";
import {
	transformForumDefaultReactionEmoji,
	transformForumTag,
	transformPermissionOverwrite,
	transformThreadMember,
	transformThreadMetadata,
	type ForumDefaultReactionEmoji,
	type PermissionOverwrite,
	type ThreadMember,
	type ThreadMetadata
} from "./Components.js";
import { resolveChannelPermissions } from "./Permissions.js";
import type { PermissionTarget } from "./Permissions.js";
import {
	createStructure,
	createStructureFromJSON,
	defineCompactProperty,
	defineComputedProperty,
	defineLazyCompactProperty,
	defineStructureSerialization,
	getStructureClient,
	parseStructureJSON,
	type Serialized
} from "../Utils.js";

/** A serialized channel permission overwrite. */
type SerializedPermissionOverwrite = Serialized<PermissionOverwrite>;

/** A serialized thread-member record. */
type SerializedThreadMember = Serialized<ThreadMember>;

/** Serialized thread archive metadata. */
type SerializedThreadMetadata = Serialized<ThreadMetadata>;

/** Shared behavior for every transformed channel. */
const BaseChannelPrototype = {
	isDMBased: channelIsDMBased,
	isGuildBased: channelIsGuildBased,
	isTextBased: channelIsTextBased,
	isVoiceBased: channelIsVoiceBased,
	isThread: channelIsThread,
	isThreadOnly: channelIsThreadOnly,
	isCategory: channelIsCategory,
	toString: channelToString
};

defineComputedProperty<BaseChannel, "createdTimestamp">(
	BaseChannelPrototype,
	"createdTimestamp",
	function (): number {
		return DiscordSnowflake.timestampFrom(this.id);
	}
);
defineComputedProperty<BaseChannel, "createdAt">(
	BaseChannelPrototype,
	"createdAt",
	function (): Date {
		return new Date(this.createdTimestamp);
	}
);
defineComputedProperty<BaseChannel, "url">(BaseChannelPrototype, "url", function (): string {
	const guildId = "guildId" in this ? (this.guildId as Snowflake | null) : null;
	return formatChannelURL(this.id, guildId);
});
defineLazyCompactProperty(
	BaseChannelPrototype,
	"flags",
	() => new ChannelFlagsBitField(),
	value => value.bitField === 0n
);

/** Shared behavior for positioned guild channels. */
const PositionedGuildChannelPrototype = Object.create(BaseChannelPrototype) as object;

Object.defineProperty(PositionedGuildChannelPrototype, "permissionsFor", {
	configurable: true,
	value(this: GuildChannel & PositionedGuildChannelFields, target: PermissionTarget) {
		return resolveChannelPermissions(
			getStructureClient(this),
			this.guildId,
			this.permissionOverwrites,
			target
		);
	}
});
defineCompactProperty(PositionedGuildChannelPrototype, "parentId", null as Snowflake | null);
defineLazyCompactProperty(
	PositionedGuildChannelPrototype,
	"permissionOverwrites",
	() => new Map<Snowflake, PermissionOverwrite>(),
	value => value.size === 0
);
defineCompactProperty(PositionedGuildChannelPrototype, "nsfw", false);
defineStructureSerialization<CategoryChannel>(PositionedGuildChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"guildId",
	"parentId",
	"name",
	"position",
	"permissionOverwrites",
	"nsfw"
]);

/** Shared behavior for guild text and announcement channels. */
const GuildTextChannelPrototype = Object.create(PositionedGuildChannelPrototype) as object;

defineCompactProperty(GuildTextChannelPrototype, "topic", null as string | null);
defineCompactProperty(GuildTextChannelPrototype, "lastMessageId", null as Snowflake | null);
defineCompactProperty(GuildTextChannelPrototype, "lastPinTimestamp", null as string | null);
defineCompactProperty(GuildTextChannelPrototype, "rateLimitPerUser", 0);
defineCompactProperty(GuildTextChannelPrototype, "defaultThreadRateLimitPerUser", 0);
defineCompactProperty(
	GuildTextChannelPrototype,
	"defaultThreadAutoArchiveDuration",
	null as TextChannel["defaultThreadAutoArchiveDuration"]
);
defineStructureSerialization<TextChannel>(GuildTextChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"guildId",
	"parentId",
	"name",
	"position",
	"permissionOverwrites",
	"nsfw",
	"topic",
	"lastMessageId",
	"lastPinTimestamp",
	"rateLimitPerUser",
	"defaultThreadRateLimitPerUser",
	"defaultThreadAutoArchiveDuration"
]);

/** Shared behavior for guild voice and stage channels. */
const VoiceChannelPrototype = Object.create(PositionedGuildChannelPrototype) as object;

defineCompactProperty(VoiceChannelPrototype, "userLimit", 0);
defineCompactProperty(VoiceChannelPrototype, "bitrate", null as number | null);
defineCompactProperty(VoiceChannelPrototype, "lastMessageId", null as Snowflake | null);
defineCompactProperty(VoiceChannelPrototype, "rateLimitPerUser", 0);
defineCompactProperty(VoiceChannelPrototype, "rtcRegion", null as string | null);
defineCompactProperty(VoiceChannelPrototype, "videoQualityMode", VideoQualityMode.Auto);
defineStructureSerialization<VoiceChannel>(VoiceChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"guildId",
	"parentId",
	"name",
	"position",
	"permissionOverwrites",
	"nsfw",
	"userLimit",
	"bitrate",
	"lastMessageId",
	"rateLimitPerUser",
	"rtcRegion",
	"videoQualityMode"
]);

/** Shared behavior for forum and media channels. */
const ThreadOnlyChannelPrototype = Object.create(PositionedGuildChannelPrototype) as object;

defineCompactProperty(ThreadOnlyChannelPrototype, "topic", null as string | null);
defineCompactProperty(ThreadOnlyChannelPrototype, "rateLimitPerUser", 0);
defineCompactProperty(ThreadOnlyChannelPrototype, "defaultThreadRateLimitPerUser", 0);
defineLazyCompactProperty(
	ThreadOnlyChannelPrototype,
	"availableTags",
	() => [] as ForumChannel["availableTags"],
	value => value.length === 0
);
defineCompactProperty(
	ThreadOnlyChannelPrototype,
	"defaultThreadAutoArchiveDuration",
	null as ForumChannel["defaultThreadAutoArchiveDuration"]
);
defineCompactProperty(
	ThreadOnlyChannelPrototype,
	"defaultReactionEmoji",
	null as ForumChannel["defaultReactionEmoji"]
);
defineCompactProperty(
	ThreadOnlyChannelPrototype,
	"defaultSortOrder",
	null as ForumChannel["defaultSortOrder"]
);
defineCompactProperty(ThreadOnlyChannelPrototype, "lastMessageId", null as Snowflake | null);
defineCompactProperty(ThreadOnlyChannelPrototype, "lastPinTimestamp", null as string | null);
defineStructureSerialization<ForumChannel>(ThreadOnlyChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"guildId",
	"parentId",
	"name",
	"position",
	"permissionOverwrites",
	"nsfw",
	"topic",
	"rateLimitPerUser",
	"defaultThreadRateLimitPerUser",
	"availableTags",
	"defaultThreadAutoArchiveDuration",
	"defaultReactionEmoji",
	"defaultSortOrder",
	"lastMessageId",
	"lastPinTimestamp",
	"defaultForumLayout"
]);

/** Shared behavior for direct-message channels. */
const DMChannelPrototype = Object.create(BaseChannelPrototype) as object;

defineCompactProperty(DMChannelPrototype, "name", null as string | null);
defineCompactProperty(DMChannelPrototype, "recipientId", null as Snowflake | null);
defineCompactProperty(DMChannelPrototype, "recipient", null as DMChannel["recipient"]);
defineCompactProperty(DMChannelPrototype, "lastMessageId", null as Snowflake | null);
defineCompactProperty(DMChannelPrototype, "lastPinTimestamp", null as string | null);
defineStructureSerialization<DMChannel>(DMChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"name",
	"recipientId",
	"recipient",
	"lastMessageId",
	"lastPinTimestamp"
]);

/** Shared behavior for group direct-message channels. */
const GroupDMChannelPrototype = Object.create(BaseChannelPrototype) as object;

Object.defineProperty(GroupDMChannelPrototype, "iconURL", {
	configurable: true,
	value(this: GroupDMChannel, options?: Parameters<GroupDMChannel["iconURL"]>[0]) {
		return this.icon
			? getStructureClient(this).rest.cdn.channelIcon(this.id, this.icon, options)
			: null;
	}
});
defineCompactProperty(GroupDMChannelPrototype, "name", null as string | null);
defineCompactProperty(GroupDMChannelPrototype, "ownerId", null as Snowflake | null);
defineCompactProperty(GroupDMChannelPrototype, "applicationId", null as Snowflake | null);
defineCompactProperty(GroupDMChannelPrototype, "lastMessageId", null as Snowflake | null);
defineCompactProperty(GroupDMChannelPrototype, "lastPinTimestamp", null as string | null);
defineCompactProperty(GroupDMChannelPrototype, "managed", false);
defineCompactProperty(GroupDMChannelPrototype, "icon", null as string | null);
defineLazyCompactProperty(
	GroupDMChannelPrototype,
	"recipientIds",
	() => [] as Snowflake[],
	value => value.length === 0
);
defineStructureSerialization<GroupDMChannel>(GroupDMChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"name",
	"ownerId",
	"applicationId",
	"lastMessageId",
	"lastPinTimestamp",
	"managed",
	"icon",
	"recipientIds"
]);

/** Shared behavior for thread channels. */
const ThreadChannelPrototype = Object.create(BaseChannelPrototype) as object;

Object.defineProperty(ThreadChannelPrototype, "permissionsFor", {
	configurable: true,
	value(this: ThreadChannel, target: PermissionTarget) {
		const client = getStructureClient(this);
		const parent = client.state.channels.get(this.parentId);
		if (parent?.isGuildBased()) return parent.permissionsFor(target);

		throw new Error(
			`Cannot resolve thread permissions: parent channel ${this.parentId} is not retained.`
		);
	}
});
defineCompactProperty(ThreadChannelPrototype, "ownerId", null as Snowflake | null);
defineCompactProperty(ThreadChannelPrototype, "rateLimitPerUser", null as number | null);
defineCompactProperty(ThreadChannelPrototype, "totalMessagesSent", null as number | null);
defineLazyCompactProperty(
	ThreadChannelPrototype,
	"appliedTagIds",
	() => [] as Snowflake[],
	value => value.length === 0
);
defineCompactProperty(ThreadChannelPrototype, "lastMessageId", null as Snowflake | null);
defineCompactProperty(ThreadChannelPrototype, "lastPinTimestamp", null as string | null);
defineCompactProperty(ThreadChannelPrototype, "member", null as ThreadChannel["member"]);
defineCompactProperty(ThreadChannelPrototype, "memberCount", 0);
defineCompactProperty(ThreadChannelPrototype, "messageCount", 0);
defineCompactProperty(
	ThreadChannelPrototype,
	"threadMetadata",
	null as ThreadChannel["threadMetadata"]
);
defineCompactProperty(ThreadChannelPrototype, "archived", false);
defineCompactProperty(ThreadChannelPrototype, "archiveTimestamp", null as string | null);
defineCompactProperty(ThreadChannelPrototype, "archivedAt", null as Date | null);
defineCompactProperty(
	ThreadChannelPrototype,
	"autoArchiveDuration",
	null as ThreadChannel["autoArchiveDuration"]
);
defineStructureSerialization<ThreadChannel>(ThreadChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"guildId",
	"parentId",
	"name",
	"ownerId",
	"rateLimitPerUser",
	"totalMessagesSent",
	"appliedTagIds",
	"lastMessageId",
	"lastPinTimestamp",
	"member",
	"memberCount",
	"messageCount",
	"threadMetadata",
	"archived",
	"archiveTimestamp",
	"archivedAt",
	"autoArchiveDuration"
]);

/** Shared behavior for partial channel structures. */
const PartialChannelPrototype = Object.create(BaseChannelPrototype) as object;

defineCompactProperty(PartialChannelPrototype, "name", null as string | null);
defineCompactProperty(PartialChannelPrototype, "guildId", null as Snowflake | null);
defineCompactProperty(PartialChannelPrototype, "parentId", null as Snowflake | null);
defineStructureSerialization<PartialChannel>(PartialChannelPrototype, [
	"id",
	"type",
	"flags",
	"createdTimestamp",
	"createdAt",
	"url",
	"name",
	"guildId",
	"parentId"
]);

/**
 * Transforms a raw Discord channel into its matching Client object.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw channel returned by Discord.
 * @returns The transformed channel.
 */
export function transformChannel(client: Client, data: APIChannel): Channel {
	switch (data.type) {
		case ChannelType.DM:
			return transformDMChannel(client, data);
		case ChannelType.GroupDM:
			return transformGroupDMChannel(client, data);
		case ChannelType.GuildText:
			return transformTextChannel(client, data);
		case ChannelType.GuildVoice:
			return transformVoiceChannel(client, data);
		case ChannelType.GuildCategory:
			return transformCategoryChannel(client, data);
		case ChannelType.GuildAnnouncement:
			return transformAnnouncementChannel(client, data);
		case ChannelType.GuildStageVoice:
			return transformStageChannel(client, data);
		case ChannelType.GuildForum:
			return transformForumChannel(client, data);
		case ChannelType.GuildMedia:
			return transformMediaChannel(client, data);
		case ChannelType.AnnouncementThread:
		case ChannelType.PublicThread:
		case ChannelType.PrivateThread:
			return transformThreadChannel(client, data);
		default:
			return transformPartialChannel(data);
	}
}

/**
 * Restores a channel previously produced by {@link Channel.toJSON}.
 *
 * @param client The client that will own the restored channel.
 * @param data The serialized channel data.
 * @returns The restored channel structure.
 */
export function channelFromJSON(client: Client, data: ChannelJSON | string): Channel {
	data = parseStructureJSON(data);
	const prototype = getChannelPrototype(data.type);

	return createStructureFromJSON<Channel>(prototype, client, data, (field, value) => {
		switch (field as PropertyKey) {
			case "flags":
				return new ChannelFlagsBitField(BigInt(value as string));
			case "permissionOverwrites":
				return new Map(
					(value as [Snowflake, SerializedPermissionOverwrite][]).map(
						([id, overwrite]) => [
							id,
							{
								...overwrite,
								allow: new PermissionsBitField(BigInt(overwrite.allow)),
								deny: new PermissionsBitField(BigInt(overwrite.deny))
							}
						]
					)
				);
			case "recipient":
				return value === null ? null : userFromJSON(client, value as UserJSON);
			case "archivedAt":
				return value === null ? null : new Date(value as string);
			case "member":
				return value === null
					? null
					: restoreThreadMember(client, value as SerializedThreadMember);
			case "threadMetadata":
				return value === null
					? null
					: restoreThreadMetadata(value as SerializedThreadMetadata);
			case "defaultReactionEmoji":
				return value === null
					? null
					: transformForumDefaultReactionEmoji({
							emoji_id: (value as ForumDefaultReactionEmoji).id,
							emoji_name: (value as ForumDefaultReactionEmoji).name
						});
			default:
				return value;
		}
	});
}

/**
 * Resolves the shared prototype for a serialized channel type.
 *
 * @param type The Discord channel type.
 * @returns The prototype used by the corresponding Client channel variant.
 */
function getChannelPrototype(type: ChannelType): object {
	switch (type) {
		case ChannelType.DM:
			return DMChannelPrototype;
		case ChannelType.GroupDM:
			return GroupDMChannelPrototype;
		case ChannelType.GuildText:
		case ChannelType.GuildAnnouncement:
			return GuildTextChannelPrototype;
		case ChannelType.GuildVoice:
		case ChannelType.GuildStageVoice:
			return VoiceChannelPrototype;
		case ChannelType.GuildCategory:
			return PositionedGuildChannelPrototype;
		case ChannelType.GuildForum:
		case ChannelType.GuildMedia:
			return ThreadOnlyChannelPrototype;
		case ChannelType.AnnouncementThread:
		case ChannelType.PublicThread:
		case ChannelType.PrivateThread:
			return ThreadChannelPrototype;
		default:
			return PartialChannelPrototype;
	}
}

/**
 * Restores a serialized thread member.
 *
 * @param client The client that owns the nested guild member.
 * @param member The serialized thread member.
 * @returns The restored thread member.
 */
function restoreThreadMember(client: Client, member: SerializedThreadMember): ThreadMember {
	return {
		...member,
		flags: new ThreadMemberFlagsBitField(BigInt(member.flags)),
		joinedAt: new Date(member.joinedAt),
		member:
			member.member === null ? null : memberFromJSON(client, member.member as MemberJSON)
	};
}

/**
 * Restores serialized thread metadata.
 *
 * @param metadata The serialized thread metadata.
 * @returns The restored thread metadata.
 */
function restoreThreadMetadata(metadata: SerializedThreadMetadata): ThreadMetadata {
	return {
		...metadata,
		archivedAt: new Date(metadata.archivedAt),
		createdAt: metadata.createdAt === null ? null : new Date(metadata.createdAt)
	};
}

/**
 * Transforms a guild text channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw guild text channel.
 * @returns The transformed text channel.
 */
export function transformTextChannel(
	client: Client,
	data: APIGuildTextChannel<ChannelType.GuildText>
): TextChannel {
	return createStructure(GuildTextChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformGuildTextFields(data)
	} as TextChannel);
}

/**
 * Transforms a guild announcement channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw announcement channel.
 * @returns The transformed announcement channel.
 */
export function transformAnnouncementChannel(
	client: Client,
	data: APINewsChannel
): AnnouncementChannel {
	return createStructure(GuildTextChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformGuildTextFields(data)
	} as AnnouncementChannel);
}

/**
 * Transforms a guild category.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw category channel.
 * @returns The transformed category.
 */
export function transformCategoryChannel(
	client: Client,
	data: APIGuildCategoryChannel
): CategoryChannel {
	return createStructure(PositionedGuildChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformPositionedGuildFields(data)
	} as CategoryChannel);
}

/**
 * Transforms a guild voice channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw voice channel.
 * @returns The transformed voice channel.
 */
export function transformVoiceChannel(client: Client, data: APIGuildVoiceChannel): VoiceChannel {
	return createStructure(VoiceChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformVoiceFields(data)
	} as VoiceChannel);
}

/**
 * Transforms a guild stage channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw stage channel.
 * @returns The transformed stage channel.
 */
export function transformStageChannel(
	client: Client,
	data: APIGuildStageVoiceChannel
): StageChannel {
	return createStructure(VoiceChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformVoiceFields(data)
	} as StageChannel);
}

/**
 * Transforms a guild forum channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw forum channel.
 * @returns The transformed forum channel.
 */
export function transformForumChannel(client: Client, data: APIGuildForumChannel): ForumChannel {
	return createStructure(ThreadOnlyChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformThreadOnlyFields(data),
		defaultForumLayout: data.default_forum_layout
	} as ForumChannel);
}

/**
 * Transforms a guild media channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw media channel.
 * @returns The transformed media channel.
 */
export function transformMediaChannel(client: Client, data: APIGuildMediaChannel): MediaChannel {
	return createStructure(ThreadOnlyChannelPrototype, client, {
		...transformBaseChannel(data),
		...transformThreadOnlyFields(data)
	} as MediaChannel);
}

/**
 * Transforms a direct-message channel.
 *
 * @param client The client that owns the channel.
 * @param data The raw direct-message channel.
 * @returns The transformed direct-message channel.
 */
export function transformDMChannel(client: Client, data: APIDMChannel): DMChannel {
	const recipient = data.recipients?.[0];
	return createStructure(DMChannelPrototype, client, {
		...transformBaseChannel(data),
		name: data.name ?? null,
		recipientId: recipient?.id ?? null,
		recipient: recipient ? transformUser(client, recipient) : null,
		lastMessageId: data.last_message_id ?? null,
		lastPinTimestamp: data.last_pin_timestamp ?? null
	} as DMChannel);
}

/**
 * Transforms a group direct-message channel.
 *
 * @param client The client that owns the channel.
 * @param data The raw group direct-message channel.
 * @returns The transformed group direct-message channel.
 */
export function transformGroupDMChannel(client: Client, data: APIGroupDMChannel): GroupDMChannel {
	return createStructure(GroupDMChannelPrototype, client, {
		...transformBaseChannel(data),
		name: data.name ?? null,
		ownerId: typeof data.owner_id === "string" ? data.owner_id : null,
		applicationId: data.application_id ?? null,
		lastMessageId: data.last_message_id ?? null,
		lastPinTimestamp: data.last_pin_timestamp ?? null,
		managed: data.managed ?? false,
		icon: typeof data.icon === "string" ? data.icon : null,
		recipientIds: data.recipients?.map(recipient => recipient.id) ?? []
	} as GroupDMChannel);
}

/**
 * Transforms a thread channel.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw thread channel.
 * @returns The transformed thread channel.
 */
export function transformThreadChannel(
	client: Client,
	data: APIThreadChannel<ThreadChannelType>
): ThreadChannel {
	const metadata = data.thread_metadata ? transformThreadMetadata(data.thread_metadata) : null;
	return createStructure(ThreadChannelPrototype, client, {
		...transformBaseChannel(data),
		name: data.name,
		guildId: requireChannelSnowflake(data.guild_id, "guild_id", data.id),
		parentId: requireChannelSnowflake(data.parent_id, "parent_id", data.id),
		ownerId: data.owner_id ?? null,
		rateLimitPerUser: data.rate_limit_per_user ?? null,
		totalMessagesSent: data.total_message_sent ?? null,
		appliedTagIds: data.applied_tags ?? [],
		lastMessageId: data.last_message_id ?? null,
		lastPinTimestamp: data.last_pin_timestamp ?? null,
		member: data.member ? transformThreadMember(data.member) : null,
		memberCount: data.member_count ?? 0,
		messageCount: data.message_count ?? 0,
		threadMetadata: metadata,
		archived: metadata?.archived ?? false,
		archiveTimestamp: metadata?.archiveTimestamp ?? null,
		archivedAt: metadata?.archivedAt ?? null,
		autoArchiveDuration: metadata?.autoArchiveDuration ?? null
	} as ThreadChannel);
}

/**
 * Transforms a channel payload without a dedicated variant.
 *
 * @param data The raw channel payload.
 * @returns The transformed partial channel.
 */
export function transformPartialChannel(data: PartialChannelPayload): PartialChannel {
	return Object.assign(Object.create(PartialChannelPrototype) as PartialChannel, {
		...transformBaseChannel(data),
		name: "name" in data ? (data.name ?? null) : null,
		guildId: "guild_id" in data ? (data.guild_id ?? null) : null,
		parentId: "parent_id" in data ? (data.parent_id ?? null) : null
	});
}

/**
 * Transforms a followed announcement channel response.
 *
 * @param data The raw followed channel response.
 * @returns The transformed followed channel.
 */
export function transformFollowedChannel(data: APIFollowedChannel): FollowedChannel {
	return { channelId: data.channel_id, webhookId: data.webhook_id };
}

/**
 * Transforms fields shared by all channel variants.
 *
 * @param data The raw base channel fields.
 * @returns The transformed base channel fields.
 */
function transformBaseChannel<Type extends ChannelType>(
	data: APIChannelBase<Type>
): Pick<BaseChannel<Type>, "id" | "type" | "flags"> {
	return {
		id: data.id,
		type: data.type,
		flags: new ChannelFlagsBitField(BigInt(data.flags ?? 0))
	};
}

/**
 * Determines whether a channel is direct-message based.
 *
 * @returns Whether the channel is a DM or group DM.
 */
function channelIsDMBased(this: BaseChannel): this is DMChannel | GroupDMChannel {
	return this.type === ChannelType.DM || this.type === ChannelType.GroupDM;
}

/**
 * Determines whether a channel belongs to a supported guild-channel variant.
 *
 * @returns Whether the channel is guild based.
 */
function channelIsGuildBased(this: BaseChannel): this is GuildChannel {
	return GuildBasedChannelTypes.has(this.type);
}

/**
 * Determines whether messages can be sent in a channel.
 *
 * @returns Whether the channel is text based.
 */
function channelIsTextBased(
	this: BaseChannel
): this is
	| TextChannel
	| AnnouncementChannel
	| VoiceChannel
	| StageChannel
	| DMChannel
	| GroupDMChannel
	| ThreadChannel {
	return TextBasedChannelTypes.has(this.type);
}

/**
 * Determines whether a channel supports voice connections.
 *
 * @returns Whether the channel is voice based.
 */
function channelIsVoiceBased(this: BaseChannel): this is VoiceChannel | StageChannel {
	return this.type === ChannelType.GuildVoice || this.type === ChannelType.GuildStageVoice;
}

/**
 * Determines whether a channel is a thread.
 *
 * @returns Whether the channel is a thread.
 */
function channelIsThread(this: BaseChannel): this is ThreadChannel {
	return (
		this.type === ChannelType.AnnouncementThread ||
		this.type === ChannelType.PublicThread ||
		this.type === ChannelType.PrivateThread
	);
}

/**
 * Determines whether a channel contains threads as its primary content.
 *
 * @returns Whether the channel is a forum or media channel.
 */
function channelIsThreadOnly(this: BaseChannel): this is ForumChannel | MediaChannel {
	return this.type === ChannelType.GuildForum || this.type === ChannelType.GuildMedia;
}

/**
 * Determines whether a channel is a category.
 *
 * @returns Whether the channel is a category.
 */
function channelIsCategory(this: BaseChannel): this is CategoryChannel {
	return this.type === ChannelType.GuildCategory;
}

/**
 * Formats a channel as a Discord mention.
 *
 * @returns A mention for the channel.
 */
function channelToString(this: BaseChannel): string {
	return `<#${this.id}>`;
}

/**
 * Creates the canonical Discord URL for a channel.
 *
 * @param channelId The channel ID.
 * @param guildId The owning guild ID, or `null` for a direct-message channel.
 * @returns The URL that opens the channel in Discord.
 */
function formatChannelURL(channelId: Snowflake, guildId: Snowflake | null): string {
	return `https://discord.com/channels/${guildId ?? "@me"}/${channelId}`;
}

/**
 * Transforms fields shared by positioned guild channels.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw guild channel.
 * @returns The transformed guild channel fields.
 */
function transformPositionedGuildFields(
	data:
		| APIGuildTextChannel<ChannelType.GuildText>
		| APINewsChannel
		| APIGuildCategoryChannel
		| APIGuildVoiceChannel
		| APIGuildStageVoiceChannel
		| APIGuildForumChannel
		| APIGuildMediaChannel
): Omit<PositionedGuildChannelFields, "permissionsFor"> {
	return {
		name: data.name,
		guildId: requireChannelSnowflake(data.guild_id, "guild_id", data.id),
		parentId: data.parent_id ?? null,
		position: data.position,
		permissionOverwrites: transformPermissionOverwrites(data.permission_overwrites),
		nsfw: data.nsfw ?? false
	};
}

/**
 * Requires channel context that Discord may omit from nested payloads.
 *
 * @param value The snowflake supplied by Discord or an owning payload.
 * @param field The API field being validated.
 * @param channelId The channel whose payload is being transformed.
 * @returns The supplied snowflake.
 * @throws When the required channel context is absent.
 */
function requireChannelSnowflake(
	value: Snowflake | null | undefined,
	field: "guild_id" | "parent_id",
	channelId: Snowflake
): Snowflake {
	if (value) return value;

	throw new TypeError(`Channel ${channelId} is missing its required ${field} context.`);
}

/**
 * Transforms fields shared by text and announcement channels.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw text or announcement channel.
 * @returns The transformed text channel fields.
 */
function transformGuildTextFields(
	data: APIGuildTextChannel<ChannelType.GuildText> | APINewsChannel
): Omit<TextChannel, keyof BaseChannel<ChannelType.GuildText> | "type" | "permissionsFor"> {
	return {
		...transformPositionedGuildFields(data),
		topic: data.topic ?? null,
		lastMessageId: data.last_message_id ?? null,
		lastPinTimestamp: data.last_pin_timestamp ?? null,
		rateLimitPerUser: data.rate_limit_per_user ?? 0,
		defaultThreadRateLimitPerUser: data.default_thread_rate_limit_per_user ?? 0,
		defaultThreadAutoArchiveDuration: data.default_auto_archive_duration ?? null
	};
}

/**
 * Transforms fields shared by voice and stage channels.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw voice or stage channel.
 * @returns The transformed voice channel fields.
 */
function transformVoiceFields(
	data: APIGuildVoiceChannel | APIGuildStageVoiceChannel
): Omit<VoiceChannelFields, "permissionsFor"> {
	return {
		...transformPositionedGuildFields(data),
		userLimit: data.user_limit ?? 0,
		bitrate: data.bitrate ?? null,
		lastMessageId: data.last_message_id ?? null,
		rateLimitPerUser: data.rate_limit_per_user ?? 0,
		rtcRegion: data.rtc_region ?? null,
		videoQualityMode: data.video_quality_mode ?? VideoQualityMode.Auto
	};
}

/**
 * Transforms fields shared by forum and media channels.
 *
 * @param client The client that owns the transformed channel.
 * @param data The raw forum or media channel.
 * @returns The transformed thread-only channel fields.
 */
function transformThreadOnlyFields(
	data: APIGuildForumChannel | APIGuildMediaChannel
): Omit<ThreadOnlyChannelFields, "permissionsFor"> {
	return {
		...transformPositionedGuildFields(data),
		topic: data.topic ?? null,
		rateLimitPerUser: data.rate_limit_per_user ?? 0,
		defaultThreadRateLimitPerUser: data.default_thread_rate_limit_per_user ?? 0,
		availableTags: data.available_tags.map(transformForumTag),
		defaultThreadAutoArchiveDuration: data.default_auto_archive_duration ?? null,
		defaultReactionEmoji: data.default_reaction_emoji
			? transformForumDefaultReactionEmoji(data.default_reaction_emoji)
			: null,
		defaultSortOrder: data.default_sort_order ?? null,
		lastMessageId: data.last_message_id ?? null,
		lastPinTimestamp: data.last_pin_timestamp ?? null
	};
}

/**
 * Transforms permission overwrites into a map keyed by target ID.
 *
 * @param overwrites The raw permission overwrites.
 * @returns The transformed permission overwrite map.
 */
function transformPermissionOverwrites(
	overwrites: readonly Parameters<typeof transformPermissionOverwrite>[0][] | undefined
): Map<Snowflake, PermissionOverwrite> {
	return new Map(
		overwrites?.map(overwrite => [overwrite.id, transformPermissionOverwrite(overwrite)]) ??
			[]
	);
}
