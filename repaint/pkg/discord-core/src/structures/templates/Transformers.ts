import type {
	APIGuildForumDefaultReactionEmoji,
	APIGuildForumTag,
	APITemplate,
	APITemplateSerializedSourceGuild,
	RESTAPIGuildCreateOverwrite,
	RESTAPIGuildCreatePartialChannel,
	RESTAPIGuildCreateRole,
	RESTPostAPIGuildChannelForumTagJSONBody
} from "@discordjs/core";
import type Client from "../../Client.js";
import {
	ChannelFlagsBitField,
	GuildSystemChannelFlagsBitField,
	PermissionsBitField
} from "../bitfields/index.js";
import { transformForumDefaultReactionEmoji } from "../channels/index.js";
import type {
	GuildTemplate,
	TemplateChannel,
	TemplateForumTag,
	TemplatePermissionOverwrite,
	TemplateRole,
	TemplateSerializedSourceGuild
} from "./Structures.js";

/**
 * The channel fields Discord may retain in a serialized guild template.
 */
type TemplateChannelPayload = RESTAPIGuildCreatePartialChannel & {
	/**
	 * The channel position.
	 */
	position?: TemplateChannel["position"];

	/**
	 * The channel topic.
	 */
	topic?: TemplateChannel["topic"];

	/**
	 * The voice-channel bitrate.
	 */
	bitrate?: TemplateChannel["bitrate"];

	/**
	 * The voice-channel user limit.
	 */
	user_limit?: TemplateChannel["userLimit"];

	/**
	 * The voice-channel RTC region.
	 */
	rtc_region?: TemplateChannel["rtcRegion"];

	/**
	 * The voice-channel video-quality mode.
	 */
	video_quality_mode?: TemplateChannel["videoQualityMode"];

	/**
	 * The channel slowmode duration.
	 */
	rate_limit_per_user?: TemplateChannel["rateLimitPerUser"];

	/**
	 * The default thread slowmode duration.
	 */
	default_thread_rate_limit_per_user?: TemplateChannel["defaultThreadRateLimitPerUser"];

	/**
	 * The default thread auto-archive duration.
	 */
	default_auto_archive_duration?: TemplateChannel["defaultAutoArchiveDuration"];

	/**
	 * The default forum layout.
	 */
	default_forum_layout?: TemplateChannel["defaultForumLayout"];

	/**
	 * The default forum sort order.
	 */
	default_sort_order?: TemplateChannel["defaultSortOrder"];

	/**
	 * The default forum reaction emoji.
	 */
	default_reaction_emoji?: APIGuildForumDefaultReactionEmoji | null;
};

/**
 * Transforms a template permission overwrite.
 *
 * @param data The raw template overwrite.
 * @returns The normalized template overwrite.
 */
export function transformTemplatePermissionOverwrite(
	data: RESTAPIGuildCreateOverwrite
): TemplatePermissionOverwrite {
	return {
		id: data.id,
		type: data.type,
		allowed: new PermissionsBitField(BigInt(data.allow ?? 0)),
		denied: new PermissionsBitField(BigInt(data.deny ?? 0))
	};
}

/**
 * Transforms a role definition stored in a guild template.
 *
 * @param data The raw template role.
 * @returns The normalized template role.
 */
export function transformTemplateRole(data: RESTAPIGuildCreateRole): TemplateRole {
	return {
		id: data.id,
		name: data.name ?? null,
		colors: data.colors
			? {
					primary: data.colors.primary_color,
					secondary: data.colors.secondary_color,
					tertiary: data.colors.tertiary_color
				}
			: null,
		hoist: data.hoist ?? false,
		mentionable: data.mentionable ?? false,
		icon: data.icon ?? null,
		unicodeEmoji: data.unicode_emoji ?? null,
		permissions: new PermissionsBitField(BigInt(data.permissions ?? 0))
	};
}

/**
 * Transforms a forum tag stored in a guild template.
 *
 * @param data The raw template forum tag.
 * @returns The normalized template forum tag.
 */
export function transformTemplateForumTag(
	data: RESTPostAPIGuildChannelForumTagJSONBody & Partial<Pick<APIGuildForumTag, "id">>
): TemplateForumTag {
	return {
		id: data.id ?? null,
		name: data.name,
		moderated: data.moderated ?? false,
		emojiId: data.emoji_id ?? null,
		emojiName: data.emoji_name ?? null
	};
}

/**
 * Transforms a channel definition stored in a guild template.
 *
 * @param data The raw template channel.
 * @returns The normalized template channel.
 */
export function transformTemplateChannel(data: RESTAPIGuildCreatePartialChannel): TemplateChannel {
	const channel = data as TemplateChannelPayload;

	return {
		id: channel.id ?? null,
		name: channel.name,
		type: channel.type ?? null,
		parentId: channel.parent_id ?? null,
		position: channel.position ?? null,
		topic: channel.topic ?? null,
		nsfw: channel.nsfw ?? false,
		bitrate: channel.bitrate ?? null,
		userLimit: channel.user_limit ?? null,
		rtcRegion: channel.rtc_region ?? null,
		videoQualityMode: channel.video_quality_mode ?? null,
		rateLimitPerUser: channel.rate_limit_per_user ?? null,
		defaultThreadRateLimitPerUser: channel.default_thread_rate_limit_per_user ?? null,
		defaultAutoArchiveDuration: channel.default_auto_archive_duration ?? null,
		defaultForumLayout: channel.default_forum_layout ?? null,
		defaultSortOrder: channel.default_sort_order ?? null,
		defaultReactionEmoji: channel.default_reaction_emoji
			? transformForumDefaultReactionEmoji(channel.default_reaction_emoji)
			: null,
		availableTags: (channel.available_tags ?? []).map(transformTemplateForumTag),
		flags: new ChannelFlagsBitField(channel.flags ?? 0),
		permissionOverwrites: (channel.permission_overwrites ?? []).map(
			transformTemplatePermissionOverwrite
		)
	};
}

/**
 * Transforms a serialized source-guild snapshot.
 *
 * @param data The raw serialized guild.
 * @returns The normalized serialized guild.
 */
export function transformTemplateSerializedSourceGuild(
	data: APITemplateSerializedSourceGuild
): TemplateSerializedSourceGuild {
	return {
		name: data.name,
		description: data.description,
		iconHash: data.icon_hash,
		preferredLocale: data.preferred_locale,
		verificationLevel: data.verification_level ?? null,
		defaultMessageNotifications: data.default_message_notifications ?? null,
		explicitContentFilter: data.explicit_content_filter ?? null,
		afkChannelId: data.afk_channel_id ?? null,
		afkTimeout: data.afk_timeout ?? null,
		systemChannelId: data.system_channel_id ?? null,
		systemChannelFlags: new GuildSystemChannelFlagsBitField(data.system_channel_flags ?? 0),
		premiumProgressBarEnabled: data.premium_progress_bar_enabled ?? false,
		roles: (data.roles ?? []).map(transformTemplateRole),
		channels: (data.channels ?? []).map(transformTemplateChannel)
	};
}

/**
 * Transforms a Discord guild template.
 *
 * @param client The client that owns the template creator.
 * @param data The raw guild template.
 * @returns The normalized guild template.
 */
export function transformGuildTemplate(client: Client, data: APITemplate): GuildTemplate {
	const createdTimestamp = Date.parse(data.created_at);
	const updatedTimestamp = Date.parse(data.updated_at);

	return {
		code: data.code,
		name: data.name,
		description: data.description,
		usageCount: data.usage_count,
		creatorId: data.creator_id,
		creator: client.state.users.upsert(data.creator.id, data.creator),
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		updatedTimestamp,
		updatedAt: new Date(updatedTimestamp),
		sourceGuildId: data.source_guild_id,
		serializedSourceGuild: transformTemplateSerializedSourceGuild(
			data.serialized_source_guild
		),
		dirty: data.is_dirty
	};
}
