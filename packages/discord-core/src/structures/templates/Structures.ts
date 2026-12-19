import type {
	ChannelType,
	ForumLayoutType,
	GuildDefaultMessageNotifications,
	GuildExplicitContentFilter,
	GuildVerificationLevel,
	Locale,
	OverwriteType,
	SortOrderType,
	ThreadAutoArchiveDuration,
	VideoQualityMode
} from "@discordjs/core";
import type {
	ChannelFlagsBitField,
	GuildSystemChannelFlagsBitField,
	PermissionsBitField
} from "../bitfields/index.js";
import type { ForumDefaultReactionEmoji } from "../channels/index.js";
import type { RoleColors } from "../guilds/index.js";
import type { User } from "../users/index.js";

/**
 * A permission overwrite stored in a guild template.
 */
export type TemplatePermissionOverwrite = {
	/**
	 * The template-local role or member ID.
	 */
	id: number | string;

	/**
	 * The overwrite target type.
	 */
	type: OverwriteType;

	/**
	 * Permissions allowed by the overwrite.
	 */
	allowed: PermissionsBitField;

	/**
	 * Permissions denied by the overwrite.
	 */
	denied: PermissionsBitField;
};

/**
 * A forum tag stored in a guild template.
 */
export type TemplateForumTag = {
	/**
	 * The tag ID when one is retained by the template.
	 */
	id: string | null;

	/**
	 * The tag name.
	 */
	name: string;

	/**
	 * Whether only moderators can apply the tag.
	 */
	moderated: boolean;

	/**
	 * The tag emoji ID.
	 */
	emojiId: string | null;

	/**
	 * The tag unicode emoji.
	 */
	emojiName: string | null;
};

/**
 * A role definition stored in a guild template.
 */
export type TemplateRole = {
	/**
	 * The template-local role ID.
	 */
	id: number | string;

	/**
	 * The role name.
	 */
	name: string | null;

	/**
	 * The role colors.
	 */
	colors: RoleColors | null;

	/**
	 * Whether the role is displayed separately in the member list.
	 */
	hoist: boolean;

	/**
	 * Whether the role is mentionable.
	 */
	mentionable: boolean;

	/**
	 * The role icon data URI.
	 */
	icon: string | null;

	/**
	 * The role unicode emoji.
	 */
	unicodeEmoji: string | null;

	/**
	 * Permissions granted to the role.
	 */
	permissions: PermissionsBitField;
};

/**
 * A channel definition stored in a guild template.
 */
export type TemplateChannel = {
	/**
	 * The template-local channel ID.
	 */
	id: number | string | null;

	/**
	 * The channel name.
	 */
	name: string;

	/**
	 * The channel type.
	 */
	type: ChannelType | null;

	/**
	 * The template-local parent channel ID.
	 */
	parentId: number | string | null;

	/**
	 * The channel position.
	 */
	position: number | null;

	/**
	 * The channel topic.
	 */
	topic: string | null;

	/**
	 * Whether the channel is age-restricted.
	 */
	nsfw: boolean;

	/**
	 * The voice-channel bitrate.
	 */
	bitrate: number | null;

	/**
	 * The voice-channel user limit.
	 */
	userLimit: number | null;

	/**
	 * The voice-channel RTC region.
	 */
	rtcRegion: string | null;

	/**
	 * The voice-channel video quality mode.
	 */
	videoQualityMode: VideoQualityMode | null;

	/**
	 * The channel slowmode duration in seconds.
	 */
	rateLimitPerUser: number | null;

	/**
	 * The default thread slowmode duration in seconds.
	 */
	defaultThreadRateLimitPerUser: number | null;

	/**
	 * The default thread auto-archive duration.
	 */
	defaultAutoArchiveDuration: ThreadAutoArchiveDuration | null;

	/**
	 * The default forum layout.
	 */
	defaultForumLayout: ForumLayoutType | null;

	/**
	 * The default forum sort order.
	 */
	defaultSortOrder: SortOrderType | null;

	/**
	 * The default forum reaction emoji.
	 */
	defaultReactionEmoji: ForumDefaultReactionEmoji | null;

	/**
	 * Forum tags available in the channel.
	 */
	availableTags: TemplateForumTag[];

	/**
	 * The channel flags.
	 */
	flags: ChannelFlagsBitField;

	/**
	 * Permission overwrites configured for the channel.
	 */
	permissionOverwrites: TemplatePermissionOverwrite[];
};

/**
 * The serialized guild snapshot stored by a template.
 */
export type TemplateSerializedSourceGuild = {
	/**
	 * The serialized guild name.
	 */
	name: string;

	/**
	 * The serialized guild description.
	 */
	description: string | null;

	/**
	 * The serialized guild icon hash.
	 */
	iconHash: string | null;

	/**
	 * The serialized guild's preferred locale.
	 */
	preferredLocale: Locale;

	/**
	 * The serialized guild verification level.
	 */
	verificationLevel: GuildVerificationLevel | null;

	/**
	 * The serialized guild notification level.
	 */
	defaultMessageNotifications: GuildDefaultMessageNotifications | null;

	/**
	 * The serialized guild explicit-content filter.
	 */
	explicitContentFilter: GuildExplicitContentFilter | null;

	/**
	 * The template-local AFK channel ID.
	 */
	afkChannelId: number | string | null;

	/**
	 * The AFK timeout in seconds.
	 */
	afkTimeout: 60 | 300 | 900 | 1800 | 3600 | null;

	/**
	 * The template-local system channel ID.
	 */
	systemChannelId: number | string | null;

	/**
	 * The serialized system-channel flags.
	 */
	systemChannelFlags: GuildSystemChannelFlagsBitField;

	/**
	 * Whether the premium progress bar is enabled.
	 */
	premiumProgressBarEnabled: boolean;

	/**
	 * Roles stored in the template.
	 */
	roles: TemplateRole[];

	/**
	 * Channels stored in the template.
	 */
	channels: TemplateChannel[];
};

/**
 * A Discord guild template.
 */
export type GuildTemplate = {
	/**
	 * The unique template code.
	 */
	code: string;

	/**
	 * The template name.
	 */
	name: string;

	/**
	 * The template description.
	 */
	description: string | null;

	/**
	 * The number of times the template was used.
	 */
	usageCount: number;

	/**
	 * The template creator's ID.
	 */
	creatorId: string;

	/**
	 * The template creator.
	 */
	creator: User;

	/**
	 * The template creation timestamp.
	 */
	createdTimestamp: number;

	/**
	 * The template creation date.
	 */
	createdAt: Date;

	/**
	 * The template's last synchronization timestamp.
	 */
	updatedTimestamp: number;

	/**
	 * The template's last synchronization date.
	 */
	updatedAt: Date;

	/**
	 * The source guild ID.
	 */
	sourceGuildId: string;

	/**
	 * The serialized source-guild snapshot.
	 */
	serializedSourceGuild: TemplateSerializedSourceGuild;

	/**
	 * Whether the template has unsynchronized changes.
	 */
	dirty: boolean | null;
};
