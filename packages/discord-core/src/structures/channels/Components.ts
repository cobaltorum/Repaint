import type {
	APIGuildForumDefaultReactionEmoji,
	APIGuildForumTag,
	APIOverwrite,
	APIThreadMember,
	APIThreadMetadata,
	OverwriteType,
	Snowflake,
	ThreadAutoArchiveDuration
} from "@discordjs/core";

import type Client from "../../Client.js";
import { PermissionsBitField, ThreadMemberFlagsBitField } from "../bitfields/index.js";
import type { Member } from "../guilds/index.js";

/**
 * A permission overwrite attached to a guild channel.
 */
export type PermissionOverwrite = {
	/**
	 * The role or user ID targeted by the overwrite.
	 */
	id: Snowflake;

	/**
	 * Whether the overwrite targets a role or member.
	 */
	type: OverwriteType;

	/**
	 * Permissions granted by the overwrite.
	 */
	allow: PermissionsBitField;

	/**
	 * Permissions denied by the overwrite.
	 */
	deny: PermissionsBitField;
};

/**
 * A tag available to threads in a forum or media channel.
 */
export type ForumTag = {
	/**
	 * The tag ID.
	 */
	id: Snowflake;

	/**
	 * The tag name.
	 */
	name: string;

	/**
	 * Whether moderators control assignment of the tag.
	 */
	moderated: boolean;

	/**
	 * The custom emoji ID assigned to the tag.
	 */
	emojiId: Snowflake | null;

	/**
	 * The standard emoji assigned to the tag.
	 */
	emojiName: string | null;

	/**
	 * The emoji value suitable for display.
	 */
	emoji: string | null;
};

/**
 * The default reaction configured for a forum or media channel.
 */
export type ForumDefaultReactionEmoji = {
	/**
	 * The custom emoji ID.
	 */
	id: Snowflake | null;

	/**
	 * The standard emoji name.
	 */
	name: string | null;

	/**
	 * Creates a display value for the emoji.
	 *
	 * @returns The standard emoji, custom emoji mention, or an empty string.
	 */
	toString(): string;
};

/**
 * Metadata that controls a thread's archive state.
 */
export type ThreadMetadata = {
	/**
	 * Whether Discord has archived the thread.
	 */
	archived: boolean;

	/**
	 * The timestamp of the latest archive status change.
	 */
	archiveTimestamp: string;

	/**
	 * The date of the latest archive status change.
	 */
	archivedAt: Date;

	/**
	 * The auto-archive duration in minutes.
	 */
	autoArchiveDuration: ThreadAutoArchiveDuration;

	/**
	 * The thread creation timestamp when Discord provides it.
	 */
	createTimestamp: string | null;

	/**
	 * The thread creation date when Discord provides it.
	 */
	createdAt: Date | null;

	/**
	 * Whether non-moderators can invite users to a private thread.
	 */
	invitable: boolean | null;

	/**
	 * Whether the thread is locked.
	 */
	locked: boolean;
};

/**
 * A user's membership record in a thread.
 */
export type ThreadMember = {
	/**
	 * Thread member flags.
	 */
	flags: ThreadMemberFlagsBitField;

	/**
	 * The thread ID when Discord includes it.
	 */
	id: Snowflake | null;

	/**
	 * The timestamp at which the user joined the thread.
	 */
	joinTimestamp: string;

	/**
	 * The date at which the user joined the thread.
	 */
	joinedAt: Date;

	/**
	 * The normalized guild member included by Discord.
	 */
	member: Member | null;

	/**
	 * The user ID when Discord includes it.
	 */
	userId: Snowflake | null;
};

/**
 * Transforms a raw channel permission overwrite.
 *
 * @param data The raw permission overwrite.
 * @returns The transformed permission overwrite.
 */
export function transformPermissionOverwrite(data: APIOverwrite): PermissionOverwrite {
	return {
		id: data.id,
		type: data.type,
		allow: new PermissionsBitField(BigInt(data.allow)),
		deny: new PermissionsBitField(BigInt(data.deny))
	};
}

/**
 * Transforms a raw forum tag.
 *
 * @param data The raw forum tag.
 * @returns The transformed forum tag.
 */
export function transformForumTag(data: APIGuildForumTag): ForumTag {
	return {
		id: data.id,
		name: data.name,
		moderated: data.moderated,
		emojiId: data.emoji_id,
		emojiName: data.emoji_name,
		emoji: data.emoji_name ?? (data.emoji_id ? `<:_:${data.emoji_id}>` : null)
	};
}

/**
 * Transforms a raw default reaction emoji.
 *
 * @param data The raw default reaction emoji.
 * @returns The transformed default reaction emoji.
 */
export function transformForumDefaultReactionEmoji(
	data: APIGuildForumDefaultReactionEmoji
): ForumDefaultReactionEmoji {
	return {
		id: data.emoji_id,
		name: data.emoji_name,
		/**
		 * Formats the configured reaction emoji.
		 *
		 * @returns The Unicode emoji or formatted custom emoji.
		 */
		toString(): string {
			return this.name ?? (this.id ? `<:_:${this.id}>` : "");
		}
	};
}

/**
 * Transforms raw thread metadata.
 *
 * @param data The raw thread metadata.
 * @returns The transformed thread metadata.
 */
export function transformThreadMetadata(data: APIThreadMetadata): ThreadMetadata {
	return {
		archived: data.archived,
		archiveTimestamp: data.archive_timestamp,
		archivedAt: new Date(data.archive_timestamp),
		autoArchiveDuration: data.auto_archive_duration,
		createTimestamp: data.create_timestamp ?? null,
		createdAt: data.create_timestamp ? new Date(data.create_timestamp) : null,
		invitable: data.invitable ?? null,
		locked: data.locked
	};
}

/**
 * Transforms a raw thread member.
 *
 * @param data The raw thread member.
 * @param client The client that owns the member.
 * @param guildId The ID of the guild that contains the member.
 * @returns The transformed thread member.
 */
export function transformThreadMember(
	data: APIThreadMember,
	client?: Client,
	guildId?: Snowflake
): ThreadMember {
	const member =
		data.member && client && guildId
			? client.state.members.upsert(`${guildId}:${data.member.user.id}`, {
					...data.member,
					guild_id: guildId
				})
			: null;

	return {
		flags: new ThreadMemberFlagsBitField(data.flags),
		id: data.id ?? null,
		joinTimestamp: data.join_timestamp,
		joinedAt: new Date(data.join_timestamp),
		member,
		userId: data.user_id ?? null
	};
}
