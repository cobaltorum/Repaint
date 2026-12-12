import {
	MessageReferenceType,
	type APIMessage,
	type APIInteractionDataResolved,
	type APIReaction,
	type Snowflake
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";

import type Client from "../../Client.js";
import { MessageFlagsBitField, PermissionsBitField } from "../bitfields/index.js";
import { transformThreadMetadata } from "../channels/Components.js";
import { channelFromJSON, type ChannelJSON } from "../channels/index.js";
import { memberFromJSON, roleFromJSON, transformMember, type MemberJSON } from "../guilds/index.js";
import { userFromJSON, type User, type UserJSON } from "../users/index.js";
import {
	messageApplicationFromJSON,
	transformMessageApplication
} from "./ApplicationTransformers.js";
import type { AttachmentJSON } from "./Attachment.js";
import { attachmentFromJSON, transformAttachment } from "./AttachmentTransformers.js";
import {
	messageComponentFromJSON,
	transformMessageComponent,
	type MessageComponentJSON
} from "./components/index.js";
import { embedFromJSON, transformEmbed, type EmbedJSON } from "./embeds/index.js";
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
import {
	transformMessageInteraction,
	transformMessageInteractionMetadata,
	transformMessageSnapshot,
	transformPoll,
	transformSticker,
	transformStickerItem
} from "./RelatedTransformers.js";
import type {
	ApplicationCommandInteractionMetadata,
	MessageApplicationJSON,
	MessageComponentInteractionMetadata,
	MessageInteraction,
	MessageInteractionMetadata,
	MessageResolvedData,
	MessageSnapshot,
	Poll,
	ResolvedChannel,
	Sticker
} from "./Related.js";
import type {
	ChannelMention,
	ChannelMentionPayload,
	MessageActivity,
	MessageActivityPayload,
	MessageCall,
	MessageCallPayload,
	MessageReference,
	MessageReferencePayload,
	Reaction,
	RoleSubscriptionData,
	RoleSubscriptionDataPayload,
	SharedClientTheme,
	SharedClientThemePayload
} from "./Components.js";
import type {
	DMMessage,
	GuildMessage,
	Message,
	MessageJSON,
	MessagePatchPayload,
	MessagePayload,
	PartialMessage
} from "./Message.js";

/** Serialized interaction-resolved entities. */
type SerializedMessageResolvedData = Serialized<MessageResolvedData>;

/** A serialized message poll. */
type SerializedPoll = Serialized<Poll>;

/** A serialized forwarded-message snapshot. */
type SerializedMessageSnapshot = Serialized<MessageSnapshot>;

/** A serialized message call. */
type SerializedMessageCall = Serialized<MessageCall>;

/** Serialized metadata for an interaction-created message. */
type SerializedMessageInteractionMetadata = Serialized<MessageInteractionMetadata>;

/** A serialized deprecated message interaction. */
type SerializedMessageInteraction = Serialized<MessageInteraction>;

/** A serialized sticker. */
type SerializedSticker = Serialized<Sticker>;

/** Shared behavior for every complete transformed message. */
const MessagePrototype = {
	/** Determines whether the message was created in a guild. */
	inGuild(this: Message): this is GuildMessage {
		return typeof this.guildId === "string";
	},

	/** Determines whether the message was created outside a guild. */
	inDM(this: Message): this is DMMessage {
		return this.guildId === null;
	},

	/** Returns the message content. */
	toString(this: Message): string {
		return this.content;
	}
};

defineComputedProperty<Message, "guild">(MessagePrototype, "guild", function (): Message["guild"] {
	return this.guildId ? (getStructureClient(this).state.guilds.get(this.guildId) ?? null) : null;
});
defineComputedProperty<Message, "channel">(
	MessagePrototype,
	"channel",
	function (): Message["channel"] {
		return getStructureClient(this).state.channels.get(this.channelId) ?? null;
	}
);
defineComputedProperty<Message, "url">(MessagePrototype, "url", function (): string | null {
	return this.guildId === undefined
		? null
		: `https://discord.com/channels/${this.guildId ?? "@me"}/${this.channelId}/${this.id}`;
});
defineComputedProperty<Message, "createdTimestamp">(
	MessagePrototype,
	"createdTimestamp",
	function (): number {
		return DiscordSnowflake.timestampFrom(this.id);
	}
);
defineComputedProperty<Message, "createdAt">(MessagePrototype, "createdAt", function (): Date {
	return new Date(this.createdTimestamp);
});
defineCompactProperty(MessagePrototype, "member", null as Message["member"]);
defineCompactProperty(MessagePrototype, "editedTimestamp", null as number | null);
defineCompactProperty(MessagePrototype, "editedAt", null as Date | null);
defineCompactProperty(MessagePrototype, "tts", false);
defineCompactProperty(MessagePrototype, "mentionEveryone", false);
defineLazyCompactProperty(
	MessagePrototype,
	"mentions",
	() => [] as Message["mentions"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"mentionRoleIds",
	() => [] as Message["mentionRoleIds"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"mentionChannels",
	() => [] as Message["mentionChannels"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"attachments",
	() => [] as Message["attachments"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"embeds",
	() => [] as Message["embeds"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"reactions",
	() => [] as Message["reactions"],
	value => value.length === 0
);
defineCompactProperty(MessagePrototype, "nonce", null as Message["nonce"]);
defineCompactProperty(MessagePrototype, "pinned", false);
defineCompactProperty(MessagePrototype, "webhookId", null as Message["webhookId"]);
defineCompactProperty(MessagePrototype, "type", 0 as Message["type"]);
defineCompactProperty(MessagePrototype, "activity", null as Message["activity"]);
defineCompactProperty(MessagePrototype, "application", null as Message["application"]);
defineCompactProperty(MessagePrototype, "applicationId", null as Message["applicationId"]);
defineCompactProperty(MessagePrototype, "messageReference", null as Message["messageReference"]);
defineLazyCompactProperty(
	MessagePrototype,
	"flags",
	() => new MessageFlagsBitField(),
	value => value.bitField === 0n
);
defineCompactProperty(MessagePrototype, "referencedMessage", null as Message["referencedMessage"]);
defineCompactProperty(
	MessagePrototype,
	"interactionMetadata",
	null as Message["interactionMetadata"]
);
defineCompactProperty(MessagePrototype, "interaction", null as Message["interaction"]);
defineCompactProperty(MessagePrototype, "thread", null as Message["thread"]);
defineLazyCompactProperty(
	MessagePrototype,
	"components",
	() => [] as Message["components"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"stickerItems",
	() => [] as Message["stickerItems"],
	value => value.length === 0
);
defineLazyCompactProperty(
	MessagePrototype,
	"stickers",
	() => [] as Message["stickers"],
	value => value.length === 0
);
defineCompactProperty(MessagePrototype, "position", null as Message["position"]);
defineCompactProperty(
	MessagePrototype,
	"roleSubscriptionData",
	null as Message["roleSubscriptionData"]
);
defineCompactProperty(MessagePrototype, "resolved", null as Message["resolved"]);
defineCompactProperty(MessagePrototype, "poll", null as Message["poll"]);
defineLazyCompactProperty(
	MessagePrototype,
	"messageSnapshots",
	() => [] as Message["messageSnapshots"],
	value => value.length === 0
);
defineCompactProperty(MessagePrototype, "call", null as Message["call"]);
defineCompactProperty(MessagePrototype, "sharedClientTheme", null as Message["sharedClientTheme"]);
defineStructureSerialization<Message>(MessagePrototype, [
	"id",
	"channelId",
	"guildId",
	"url",
	"createdTimestamp",
	"createdAt",
	"author",
	"member",
	"content",
	"editedTimestamp",
	"editedAt",
	"tts",
	"mentionEveryone",
	"mentions",
	"mentionRoleIds",
	"mentionChannels",
	"attachments",
	"embeds",
	"reactions",
	"nonce",
	"pinned",
	"webhookId",
	"type",
	"activity",
	"application",
	"applicationId",
	"messageReference",
	"flags",
	"referencedMessage",
	"interactionMetadata",
	"interaction",
	"thread",
	"components",
	"stickerItems",
	"stickers",
	"position",
	"roleSubscriptionData",
	"resolved",
	"poll",
	"messageSnapshots",
	"call",
	"sharedClientTheme"
]);

/**
 * Transforms complete Discord message data into a normalized message.
 *
 * @param client The client that owns the transformed message.
 * @param data The complete raw message data.
 * @returns The transformed message.
 */
export function transformMessage(client: Client, data: MessagePayload): Message {
	const guildId = resolveMessageGuildId(client, data);
	if (guildId !== undefined && data.guild_id === undefined)
		data = { ...data, guild_id: guildId };
	const editedTimestamp = data.edited_timestamp ? Date.parse(data.edited_timestamp) : null;
	const member = transformMessageMember(client, data);
	const author = member?.user ?? client.state.users.upsert(data.author.id, data.author);

	return createStructure(MessagePrototype, client, {
		id: data.id,
		channelId: data.channel_id,
		guildId,
		author,
		member,
		content: data.content,
		editedTimestamp,
		editedAt: editedTimestamp === null ? null : new Date(editedTimestamp),
		tts: data.tts,
		mentionEveryone: data.mention_everyone,
		mentions: data.mentions.map(user => client.state.users.upsert(user.id, user)),
		mentionRoleIds: data.mention_roles,
		mentionChannels: (data.mention_channels ?? []).map(transformChannelMention),
		attachments: data.attachments.map(attachment => transformAttachment(client, attachment)),
		embeds: data.embeds.map(transformEmbed),
		reactions: (data.reactions ?? []).map(transformReaction),
		nonce: data.nonce ?? null,
		pinned: data.pinned,
		webhookId: data.webhook_id ?? null,
		type: data.type,
		activity: data.activity ? transformMessageActivity(data.activity) : null,
		application: data.application
			? transformMessageApplication(client, data.application)
			: null,
		applicationId: data.application_id ?? null,
		messageReference: data.message_reference
			? transformMessageReference(data.message_reference)
			: null,
		flags: new MessageFlagsBitField(data.flags ?? 0),
		referencedMessage: data.referenced_message
			? transformMessage(client, {
					...data.referenced_message,
					guild_id: data.guild_id
				})
			: null,
		interactionMetadata: data.interaction_metadata
			? transformMessageInteractionMetadata(client, data.interaction_metadata)
			: null,
		interaction: data.interaction
			? transformMessageInteraction(client, data.interaction, data.guild_id ?? null)
			: null,
		thread: data.thread ? client.state.channels.upsert(data.thread.id, data.thread) : null,
		components: (data.components ?? []).map(transformMessageComponent),
		stickerItems: (data.sticker_items ?? []).map(transformStickerItem),
		stickers: (data.stickers ?? []).map(sticker => transformSticker(client, sticker)),
		position: data.position ?? null,
		roleSubscriptionData: data.role_subscription_data
			? transformRoleSubscriptionData(data.role_subscription_data)
			: null,
		resolved: data.resolved
			? transformMessageResolvedData(client, data.resolved, data.guild_id ?? null)
			: null,
		poll: data.poll ? transformPoll(data.poll) : null,
		messageSnapshots: (data.message_snapshots ?? []).map(snapshot =>
			transformMessageSnapshot(client, snapshot)
		),
		call: data.call ? transformMessageCall(data.call) : null,
		sharedClientTheme: data.shared_client_theme
			? transformSharedClientTheme(data.shared_client_theme)
			: null
	} as Message);
}

/**
 * Restores a message previously produced by {@link Message.toJSON}.
 *
 * @param client The client that will own the restored message.
 * @param data The serialized message data.
 * @returns The restored message structure.
 */
export function messageFromJSON(client: Client, data: MessageJSON | string): Message {
	return createStructureFromJSON<Message>(
		MessagePrototype,
		client,
		parseStructureJSON(data),
		(field, value) => {
			switch (field) {
				case "author":
					return userFromJSON(client, value as UserJSON);
				case "member":
					return value === null ? null : memberFromJSON(client, value as MemberJSON);
				case "editedAt":
					return value === null ? null : new Date(value as string);
				case "mentions":
					return (value as UserJSON[]).map(user => userFromJSON(client, user));
				case "attachments":
					return (value as AttachmentJSON[]).map(attachment =>
						attachmentFromJSON(client, attachment)
					);
				case "embeds":
					return (value as EmbedJSON[]).map(embedFromJSON);
				case "application":
					return value === null
						? null
						: messageApplicationFromJSON(client, value as MessageApplicationJSON);
				case "flags":
					return new MessageFlagsBitField(BigInt(value as string));
				case "referencedMessage":
					return value === null
						? null
						: messageFromJSON(client, value as MessageJSON);
				case "interactionMetadata":
					return value === null
						? null
						: restoreMessageInteractionMetadata(
								client,
								value as SerializedMessageInteractionMetadata
							);
				case "interaction":
					return value === null
						? null
						: restoreMessageInteraction(
								client,
								value as SerializedMessageInteraction
							);
				case "thread":
					return value === null
						? null
						: channelFromJSON(client, value as ChannelJSON);
				case "components":
					return (value as MessageComponentJSON[]).map(messageComponentFromJSON);
				case "resolved":
					return value === null
						? null
						: restoreMessageResolvedData(
								client,
								value as SerializedMessageResolvedData
							);
				case "poll": {
					if (value === null) return null;

					const poll = value as SerializedPoll;
					return {
						...poll,
						expiresAt: poll.expiresAt === null ? null : new Date(poll.expiresAt)
					};
				}
				case "messageSnapshots":
					return (value as SerializedMessageSnapshot[]).map(snapshot =>
						restoreMessageSnapshot(client, snapshot)
					);
				case "stickers":
					return (value as SerializedSticker[]).map(sticker =>
						restoreSticker(client, sticker)
					);
				case "call": {
					if (value === null) return null;

					const call = value as SerializedMessageCall;
					return {
						...call,
						endedAt: call.endedAt === null ? null : new Date(call.endedAt)
					};
				}
				default:
					return value;
			}
		}
	);
}

/**
 * Restores interaction metadata attached to a message.
 *
 * @param client The client that owns nested users.
 * @param metadata The serialized interaction metadata.
 * @returns The restored interaction metadata.
 */
function restoreMessageInteractionMetadata(
	client: Client,
	metadata: SerializedMessageInteractionMetadata
): MessageInteractionMetadata {
	if ("targetUser" in metadata) {
		return {
			...metadata,
			user: userFromJSON(client, metadata.user),
			targetUser:
				metadata.targetUser === null ? null : userFromJSON(client, metadata.targetUser)
		};
	}

	if ("triggeringInteractionMetadata" in metadata) {
		return {
			...metadata,
			user: userFromJSON(client, metadata.user),
			triggeringInteractionMetadata: restoreMessageInteractionMetadata(
				client,
				metadata.triggeringInteractionMetadata
			) as ApplicationCommandInteractionMetadata | MessageComponentInteractionMetadata
		};
	}

	return {
		...metadata,
		user: userFromJSON(client, metadata.user)
	};
}

/**
 * Restores deprecated interaction data attached to a message.
 *
 * @param client The client that owns nested structures.
 * @param interaction The serialized interaction.
 * @returns The restored interaction data.
 */
function restoreMessageInteraction(
	client: Client,
	interaction: SerializedMessageInteraction
): MessageInteraction {
	return {
		...interaction,
		user: userFromJSON(client, interaction.user),
		member: interaction.member === null ? null : memberFromJSON(client, interaction.member)
	};
}

/**
 * Restores a sticker uploader nested in serialized sticker data.
 *
 * @param client The client that owns the nested user.
 * @param sticker The serialized sticker.
 * @returns The restored sticker.
 */
function restoreSticker(client: Client, sticker: SerializedSticker): Sticker {
	return {
		...sticker,
		user: sticker.user === null ? null : userFromJSON(client, sticker.user)
	};
}

/**
 * Restores entity maps attached to interaction-created messages.
 *
 * @param client The client that owns the nested structures.
 * @param resolved The serialized resolved entities.
 * @returns The restored entity maps.
 */
function restoreMessageResolvedData(
	client: Client,
	resolved: SerializedMessageResolvedData
): MessageResolvedData {
	return {
		users: restoreMap(resolved.users, user => userFromJSON(client, user)),
		members: restoreMap(resolved.members, member => memberFromJSON(client, member)),
		roles: restoreMap(resolved.roles, role => roleFromJSON(client, role)),
		channels: restoreMap(resolved.channels, channel => ({
			...channel,
			permissions: new PermissionsBitField(BigInt(channel.permissions)),
			threadMetadata:
				channel.threadMetadata === null
					? null
					: {
							...channel.threadMetadata,
							archivedAt: new Date(channel.threadMetadata.archivedAt),
							createdAt:
								channel.threadMetadata.createdAt === null
									? null
									: new Date(channel.threadMetadata.createdAt)
						}
		})),
		messages: restoreMap(resolved.messages, message => messageFromJSON(client, message)),
		attachments: restoreMap(resolved.attachments, attachment =>
			attachmentFromJSON(client, attachment)
		)
	};
}

/**
 * Restores a serialized map represented as JSON-safe entry tuples.
 *
 * @param entries The serialized map entries.
 * @param restore Restores an individual entry value.
 * @returns The restored map.
 */
function restoreMap<Key, Value, Restored>(
	entries: [Key, Value][],
	restore: (value: Value) => Restored
): Map<Key, Restored> {
	return new Map(entries.map(([key, value]) => [key, restore(value)]));
}

/**
 * Restores a serialized forwarded-message snapshot.
 *
 * @param client The client that owns nested users.
 * @param snapshot The serialized snapshot.
 * @returns The restored message snapshot.
 */
function restoreMessageSnapshot(
	client: Client,
	snapshot: SerializedMessageSnapshot
): MessageSnapshot {
	return {
		...snapshot,
		createdAt: new Date(snapshot.createdAt),
		editedAt: snapshot.editedAt === null ? null : new Date(snapshot.editedAt),
		mentions: snapshot.mentions.map(user => userFromJSON(client, user)),
		attachments: snapshot.attachments.map(attachment =>
			attachmentFromJSON(client, attachment)
		),
		embeds: snapshot.embeds.map(embedFromJSON),
		flags: new MessageFlagsBitField(BigInt(snapshot.flags)),
		components: snapshot.components.map(messageComponentFromJSON),
		stickers: snapshot.stickers.map(sticker => restoreSticker(client, sticker))
	};
}

/**
 * Transforms the fields present in an incomplete message update.
 *
 * @remarks Omitted properties are excluded from the returned patch so cached
 * values remain unchanged. Present nullable properties are normalized to
 * `null`, and present optional collections are normalized to empty arrays.
 *
 * @param client The client that owns the transformed message.
 * @param data The partial raw message update.
 * @returns Fields that can be applied to a cached message.
 */
export function transformMessagePatch(client: Client, data: MessagePatchPayload): Partial<Message> {
	const patch: Partial<Message> = {};
	const retained = client.state.messages.peek(data.id);
	const guildId = resolveMessageGuildId(client, data);
	if (guildId !== undefined && data.guild_id === undefined)
		data = { ...data, guild_id: guildId };

	if (data.guild_id !== undefined) patch.guildId = data.guild_id;
	if (data.member && data.guild_id) {
		patch.member = transformMessageMember(client, data, retained?.author);
	}
	if (data.author)
		patch.author =
			patch.member?.user ?? client.state.users.upsert(data.author.id, data.author);
	if (data.content !== undefined) patch.content = data.content;

	if (data.edited_timestamp !== undefined) {
		patch.editedTimestamp = data.edited_timestamp ? Date.parse(data.edited_timestamp) : null;
		patch.editedAt = patch.editedTimestamp === null ? null : new Date(patch.editedTimestamp);
	}

	if (data.tts !== undefined) patch.tts = data.tts;
	if (data.mention_everyone !== undefined) patch.mentionEveryone = data.mention_everyone;

	if (data.mentions !== undefined) {
		patch.mentions = data.mentions.map(user => client.state.users.upsert(user.id, user));
	}

	if (data.mention_roles !== undefined) patch.mentionRoleIds = data.mention_roles;

	if (data.mention_channels !== undefined) {
		patch.mentionChannels = data.mention_channels.map(transformChannelMention);
	}

	if (data.attachments !== undefined) {
		patch.attachments = data.attachments.map(attachment =>
			transformAttachment(client, attachment)
		);
	}

	if (data.embeds !== undefined) patch.embeds = data.embeds.map(transformEmbed);
	if (data.reactions !== undefined) patch.reactions = data.reactions.map(transformReaction);
	if ("nonce" in data) patch.nonce = data.nonce ?? null;
	if (data.pinned !== undefined) patch.pinned = data.pinned;
	if ("webhook_id" in data) patch.webhookId = data.webhook_id ?? null;
	if (data.type !== undefined) patch.type = data.type;

	if ("activity" in data) {
		patch.activity = data.activity ? transformMessageActivity(data.activity) : null;
	}

	if ("application" in data) {
		patch.application = data.application
			? transformMessageApplication(client, data.application)
			: null;
	}
	if ("application_id" in data) patch.applicationId = data.application_id ?? null;

	if ("message_reference" in data) {
		patch.messageReference = data.message_reference
			? transformMessageReference(data.message_reference)
			: null;
	}

	if ("flags" in data) patch.flags = new MessageFlagsBitField(data.flags ?? 0);

	if ("referenced_message" in data) {
		patch.referencedMessage = data.referenced_message
			? transformMessage(client, {
					...data.referenced_message,
					guild_id: data.guild_id
				})
			: null;
	}

	if ("interaction_metadata" in data) {
		patch.interactionMetadata = data.interaction_metadata
			? transformMessageInteractionMetadata(client, data.interaction_metadata)
			: null;
	}

	if ("interaction" in data) {
		patch.interaction = data.interaction
			? transformMessageInteraction(client, data.interaction, data.guild_id ?? null)
			: null;
	}

	if ("thread" in data) {
		patch.thread = data.thread
			? client.state.channels.upsert(data.thread.id, data.thread)
			: null;
	}

	if ("components" in data) {
		patch.components = (data.components ?? []).map(transformMessageComponent);
	}

	if ("sticker_items" in data) {
		patch.stickerItems = (data.sticker_items ?? []).map(transformStickerItem);
	}

	if ("stickers" in data) {
		patch.stickers = (data.stickers ?? []).map(sticker => transformSticker(client, sticker));
	}
	if ("position" in data) patch.position = data.position ?? null;

	if ("role_subscription_data" in data) {
		patch.roleSubscriptionData = data.role_subscription_data
			? transformRoleSubscriptionData(data.role_subscription_data)
			: null;
	}

	if ("resolved" in data) {
		patch.resolved = data.resolved
			? transformMessageResolvedData(client, data.resolved, data.guild_id ?? null)
			: null;
	}

	if ("poll" in data) patch.poll = data.poll ? transformPoll(data.poll) : null;

	if ("message_snapshots" in data) {
		patch.messageSnapshots = (data.message_snapshots ?? []).map(snapshot =>
			transformMessageSnapshot(client, snapshot)
		);
	}
	if ("call" in data) patch.call = data.call ? transformMessageCall(data.call) : null;

	if ("shared_client_theme" in data) {
		patch.sharedClientTheme = data.shared_client_theme
			? transformSharedClientTheme(data.shared_client_theme)
			: null;
	}

	return patch;
}

/**
 * Creates a transient message view from an incomplete update payload.
 *
 * @param client The client that owns the transformed message.
 * @param data The partial raw message update.
 * @returns A partial message with normalized identity fields and any supplied data.
 */
export function transformPartialMessage(client: Client, data: MessagePatchPayload): PartialMessage {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		channelId: data.channel_id,
		guildId: resolveMessageGuildId(client, data),
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		...transformMessagePatch(client, data)
	};
}

/**
 * Transforms a raw channel mention.
 *
 * @param data The raw channel mention.
 * @returns The transformed channel mention.
 */
export function transformChannelMention(data: ChannelMentionPayload): ChannelMention {
	return {
		id: data.id,
		guildId: data.guild_id,
		type: data.type,
		name: data.name
	};
}

/**
 * Transforms a raw message reference.
 *
 * @param data The raw message reference.
 * @returns The transformed message reference.
 */
export function transformMessageReference(data: MessageReferencePayload): MessageReference {
	return {
		type: data.type ?? MessageReferenceType.Default,
		messageId: data.message_id ?? null,
		channelId: data.channel_id,
		guildId: data.guild_id ?? null
	};
}

/**
 * Transforms a raw message activity.
 *
 * @param data The raw message activity.
 * @returns The transformed message activity.
 */
export function transformMessageActivity(data: MessageActivityPayload): MessageActivity {
	return {
		type: data.type,
		partyId: data.party_id ?? null
	};
}

/**
 * Transforms a raw message reaction.
 *
 * @param data The raw reaction.
 * @returns The transformed reaction.
 */
export function transformReaction(data: APIReaction): Reaction {
	return {
		count: data.count,
		countDetails: {
			normal: data.count_details.normal,
			burst: data.count_details.burst
		},
		me: data.me,
		meBurst: data.me_burst,
		emoji: {
			id: data.emoji.id,
			name: data.emoji.name,
			animated: data.emoji.animated ?? false
		},
		burstColors: data.burst_colors.map(color => Number.parseInt(color, 16))
	};
}

/**
 * Transforms raw role subscription data.
 *
 * @param data The raw role subscription data.
 * @returns The transformed role subscription data.
 */
export function transformRoleSubscriptionData(
	data: RoleSubscriptionDataPayload
): RoleSubscriptionData {
	return {
		roleSubscriptionListingId: data.role_subscription_listing_id,
		tierName: data.tier_name,
		totalMonthsSubscribed: data.total_months_subscribed,
		isRenewal: data.is_renewal
	};
}

/**
 * Transforms raw message call data.
 *
 * @param data The raw call data.
 * @returns The transformed call data.
 */
export function transformMessageCall(data: MessageCallPayload): MessageCall {
	const endedTimestamp = data.ended_timestamp ? Date.parse(data.ended_timestamp) : null;

	return {
		participantIds: data.participants,
		endedTimestamp,
		endedAt: endedTimestamp === null ? null : new Date(endedTimestamp)
	};
}

/**
 * Transforms a raw shared client theme.
 *
 * @param data The raw shared client theme.
 * @returns The transformed shared client theme.
 */
export function transformSharedClientTheme(data: SharedClientThemePayload): SharedClientTheme {
	return {
		colors: data.colors.map(color => Number.parseInt(color, 16)),
		gradientAngle: data.gradient_angle,
		baseMix: data.base_mix,
		baseTheme: data.base_theme ?? null
	};
}

/**
 * Transforms entities resolved for message interaction data.
 *
 * @param client The client that owns the transformed entities.
 * @param data The raw resolved entity maps.
 * @param guildId The guild containing the message.
 * @returns Maps containing transformed Client structures.
 */
export function transformMessageResolvedData(
	client: Client,
	data: unknown,
	guildId: Snowflake | null
): MessageResolvedData {
	const resolved = data as APIInteractionDataResolved & {
		/**
		 * Messages resolved for message context-menu commands.
		 */
		messages?: Record<Snowflake, APIMessage>;
	};
	const users = new Map(
		Object.entries(resolved.users ?? {}).map(([id, user]) => [
			id,
			client.state.users.upsert(id, user)
		])
	);
	const members = new Map();

	if (guildId) {
		for (const [id, member] of Object.entries(resolved.members ?? {})) {
			const user = resolved.users?.[id];
			if (!user) continue;

			members.set(
				id,
				transformMember(
					client,
					{
						...member,
						user,
						guild_id: guildId
					},
					users.get(id)
				)
			);
		}
	}

	const roles = new Map(
		guildId
			? Object.entries(resolved.roles ?? {}).map(([id, role]) => [
					id,
					client.state.upsertRole({ ...role, guild_id: guildId })
				])
			: []
	);
	const channels = new Map(
		Object.entries(resolved.channels ?? {}).map(([id, channel]) => [
			id,
			transformResolvedChannel(channel)
		])
	);
	const messages = new Map(
		Object.entries(resolved.messages ?? {}).map(([id, message]) => [
			id,
			transformMessage(client, { ...message, guild_id: guildId ?? undefined })
		])
	);
	const attachments = new Map(
		Object.entries(resolved.attachments ?? {}).map(([id, attachment]) => [
			id,
			transformAttachment(client, attachment)
		])
	);

	return {
		users,
		members,
		roles,
		channels,
		messages,
		attachments
	};
}

/**
 * Transforms a partial channel supplied in interaction resolved data.
 *
 * @param data The raw resolved channel.
 * @returns The transformed resolved channel.
 */
function transformResolvedChannel(
	data: NonNullable<APIInteractionDataResolved["channels"]>[Snowflake]
): ResolvedChannel {
	return {
		id: data.id,
		type: data.type,
		name: data.name ?? null,
		permissions: new PermissionsBitField(BigInt(data.permissions ?? 0)),
		parentId: "parent_id" in data ? (data.parent_id ?? null) : null,
		threadMetadata:
			"thread_metadata" in data && data.thread_metadata
				? transformThreadMetadata(data.thread_metadata)
				: null
	};
}

/**
 * Transforms and retains guild member data carried by a message.
 *
 * @param client The client that owns the transformed member.
 * @param data The message payload containing member context.
 * @param author The retained author used when a partial update omits its raw user.
 * @returns The transformed member, or `null` for a DM or absent member payload.
 */
function transformMessageMember(
	client: Client,
	data: Pick<MessagePatchPayload, "guild_id" | "member" | "author">,
	author?: User
): Message["member"] {
	if (!data.member || !data.guild_id) return null;
	const user =
		data.author ??
		(author
			? {
					id: author.id,
					username: author.username,
					discriminator: author.discriminator,
					global_name: author.globalName,
					avatar: author.avatar
				}
			: undefined);
	if (!user) return null;

	const payload = {
		...data.member,
		guild_id: data.guild_id,
		user
	};
	return (
		client.state.members.patch(`${data.guild_id}:${user.id}`, payload) ??
		client.state.members.upsert(`${data.guild_id}:${user.id}`, payload)
	);
}

/** Resolves explicit or retained context without mistaking an unknown REST channel for a DM. */
function resolveMessageGuildId(
	client: Client,
	data: Pick<MessagePatchPayload, "id" | "channel_id" | "guild_id">
): Snowflake | null | undefined {
	if (data.guild_id !== undefined) return data.guild_id;
	const channel = client.state.channels.peek(data.channel_id);
	if (channel?.isGuildBased()) return channel.guildId;
	if (channel?.isDMBased()) return null;
	const retained = client.state.messages.peek(data.id);
	return retained?.channelId === data.channel_id ? retained.guildId : undefined;
}
