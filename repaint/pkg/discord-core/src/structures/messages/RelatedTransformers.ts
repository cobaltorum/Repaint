import {
	InteractionType,
	type GuildMemberFlags,
	type APIMessageInteraction,
	type APIMessageInteractionMetadata,
	type APIMessageSnapshot,
	type APIPartialEmoji,
	type APIPoll,
	type APIPollMedia,
	type APISticker,
	type APIStickerItem,
	type Snowflake
} from "@discordjs/core";

import type Client from "../../Client.js";
import { MessageFlagsBitField } from "../bitfields/index.js";
import { transformMember } from "../guilds/Transformers.js";
import { transformAttachment } from "./AttachmentTransformers.js";
import { transformMessageComponent } from "./components/index.js";
import { transformEmbed } from "./embeds/index.js";
import type {
	ApplicationCommandInteractionMetadata,
	BaseMessageInteractionMetadata,
	MessageComponentInteractionMetadata,
	MessageInteraction,
	MessageInteractionMetadata,
	MessageSnapshot,
	ModalSubmitInteractionMetadata,
	Poll,
	PollEmoji,
	PollMedia,
	Sticker,
	StickerItem
} from "./Related.js";

/**
 * Transforms a raw poll attached to a message.
 *
 * @param data The raw poll data.
 * @returns The transformed poll.
 */
export function transformPoll(data: APIPoll): Poll {
	const expiresTimestamp = data.expiry ? Date.parse(data.expiry) : null;

	return {
		question: transformPollMedia(data.question),
		answers: data.answers.map(answer => ({
			id: answer.answer_id,
			media: transformPollMedia(answer.poll_media)
		})),
		expiresTimestamp,
		expiresAt: expiresTimestamp === null ? null : new Date(expiresTimestamp),
		allowMultiselect: data.allow_multiselect,
		layoutType: data.layout_type,
		results: data.results
			? {
					finalized: data.results.is_finalized,
					answerCounts: data.results.answer_counts.map(answer => ({
						id: answer.id,
						count: answer.count,
						meVoted: answer.me_voted
					}))
				}
			: null
	};
}

/**
 * Transforms text and emoji displayed by a poll.
 *
 * @param data The raw poll media.
 * @returns The transformed poll media.
 */
export function transformPollMedia(data: APIPollMedia): PollMedia {
	return {
		text: data.text ?? null,
		emoji: data.emoji ? transformPollEmoji(data.emoji) : null
	};
}

/**
 * Transforms an emoji displayed by a poll.
 *
 * @param data The raw partial emoji.
 * @returns The transformed poll emoji.
 */
export function transformPollEmoji(data: APIPartialEmoji): PollEmoji {
	return {
		id: data.id,
		name: data.name,
		animated: data.animated ?? false
	};
}

/**
 * Transforms a compact sticker item.
 *
 * @param data The raw sticker item.
 * @returns The transformed sticker item.
 */
export function transformStickerItem(data: APIStickerItem): StickerItem {
	return {
		id: data.id,
		name: data.name,
		formatType: data.format_type
	};
}

/**
 * Transforms a complete legacy sticker payload.
 *
 * @param client The client that owns the transformed sticker.
 * @param data The raw sticker data.
 * @returns The transformed sticker.
 */
export function transformSticker(client: Client, data: APISticker): Sticker {
	return {
		...transformStickerItem(data),
		packId: data.pack_id ?? null,
		description: data.description,
		tags: data.tags,
		type: data.type,
		available: data.available ?? true,
		guildId: data.guild_id ?? null,
		user: data.user ? client.state.users.upsert(data.user.id, data.user) : null,
		sortValue: data.sort_value ?? null
	};
}

/**
 * Transforms metadata for the interaction that produced a message.
 *
 * @param client The client that owns the transformed metadata.
 * @param data The raw interaction metadata.
 * @returns The transformed concrete interaction metadata.
 */
export function transformMessageInteractionMetadata(
	client: Client,
	data: APIMessageInteractionMetadata
): MessageInteractionMetadata {
	const base = transformMessageInteractionMetadataBase(client, data);

	switch (data.type) {
		case InteractionType.ApplicationCommand:
			return {
				...base,
				targetUser: data.target_user
					? client.state.users.upsert(data.target_user.id, data.target_user)
					: null,
				targetMessageId: data.target_message_id ?? null
			} as ApplicationCommandInteractionMetadata;
		case InteractionType.MessageComponent:
			return {
				...base,
				interactedMessageId: data.interacted_message_id
			} as MessageComponentInteractionMetadata;
		case InteractionType.ModalSubmit:
			return {
				...base,
				triggeringInteractionMetadata: transformMessageInteractionMetadata(
					client,
					data.triggering_interaction_metadata
				)
			} as ModalSubmitInteractionMetadata;
	}
}

/**
 * Transforms fields shared by every message interaction metadata variant.
 *
 * @param client The client that owns the transformed metadata.
 * @param data The raw interaction metadata.
 * @returns The transformed common metadata fields.
 */
function transformMessageInteractionMetadataBase(
	client: Client,
	data: APIMessageInteractionMetadata
): BaseMessageInteractionMetadata<APIMessageInteractionMetadata["type"]> {
	return {
		id: data.id,
		type: data.type,
		user: client.state.users.upsert(data.user.id, data.user),
		authorizingIntegrationOwners: data.authorizing_integration_owners,
		originalResponseMessageId: data.original_response_message_id ?? null
	};
}

/**
 * Transforms deprecated interaction data attached to a message.
 *
 * @param client The client that owns the transformed interaction.
 * @param data The raw deprecated interaction data.
 * @param guildId The guild containing the message.
 * @returns The transformed interaction data.
 */
export function transformMessageInteraction(
	client: Client,
	data: APIMessageInteraction,
	guildId: Snowflake | null
): MessageInteraction {
	const user = client.state.users.upsert(data.user.id, data.user);
	const member =
		data.member && guildId
			? transformMember(client, {
					...data.member,
					user: data.user,
					guild_id: guildId,
					flags: 0 as GuildMemberFlags
				})
			: null;

	return {
		id: data.id,
		type: data.type,
		name: data.name,
		user,
		member
	};
}

/**
 * Transforms a forwarded message snapshot.
 *
 * @param client The client that owns the transformed snapshot.
 * @param data The raw message snapshot.
 * @returns The transformed message snapshot.
 */
export function transformMessageSnapshot(
	client: Client,
	data: APIMessageSnapshot
): MessageSnapshot {
	const createdTimestamp = Date.parse(data.message.timestamp);
	const editedTimestamp = data.message.edited_timestamp
		? Date.parse(data.message.edited_timestamp)
		: null;

	return {
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		editedTimestamp,
		editedAt: editedTimestamp === null ? null : new Date(editedTimestamp),
		content: data.message.content,
		mentions: data.message.mentions.map(user => client.state.users.upsert(user.id, user)),
		mentionRoleIds: data.message.mention_roles,
		attachments: data.message.attachments.map(attachment =>
			transformAttachment(client, attachment)
		),
		embeds: data.message.embeds.map(transformEmbed),
		type: data.message.type,
		flags: new MessageFlagsBitField(data.message.flags ?? 0),
		components: (data.message.components ?? []).map(transformMessageComponent),
		stickerItems: (data.message.sticker_items ?? []).map(transformStickerItem),
		stickers: (data.message.stickers ?? []).map(sticker => transformSticker(client, sticker))
	};
}
