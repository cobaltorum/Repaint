import type {
	Snowflake,
	GuildVerificationLevel,
	GuildDefaultMessageNotifications,
	GuildExplicitContentFilter,
	GuildMFALevel,
	GuildPremiumTier,
	GuildNSFWLevel,
	GuildFeature,
	GuildHubType,
	Locale
} from "@discordjs/core";
import type { GuildSystemChannelFlagsBitField, PermissionsBitField } from "../bitfields/index.js";
import type { Emoji } from "../emojis/index.js";
import type { Sticker } from "../messages/index.js";
import type { Role } from "./Role.js";
import type { GuildIncidentsData, WelcomeScreen } from "./Related.js";
import type { SerializableStructure, SerializedStructure } from "../Utils.js";

/**
 * A Discord guild and its normalized configuration.
 */
export type Guild = SerializableStructure & {
	/**
	 * The id of the guild.
	 */
	id: Snowflake;

	/**
	 * Whether the current user owns the guild, when Discord supplied that context.
	 */
	owner: boolean;

	/**
	 * The id of the guild owner.
	 */
	ownerId: Snowflake;

	/**
	 * The current user's permissions in the guild, when supplied.
	 */
	permissions: PermissionsBitField | null;

	/**
	 * The id of the channel where guild notices such as welcome messages and boost events are posted.
	 */
	systemChannelId: Snowflake | null;

	/**
	 * The id of the channel where Community guilds can display rules and/or guidelines.
	 */
	rulesChannelId: Snowflake | null;

	/**
	 * The channel where Community administrators receive Discord notices.
	 */
	publicUpdatesChannelId: Snowflake | null;

	/**
	 * The channel where guild safety alerts are posted.
	 */
	safetyAlertsChannelId: Snowflake | null;

	/**
	 * The ID of the guild's AFK channel.
	 */
	afkChannelId?: Snowflake;

	/**
	 * AFK timeout in seconds, can be set to: `60`, `300`, `900`, `1800`, `3600`.
	 */
	afkTimeout: 1800 | 3600 | 60 | 300 | 900;

	/**
	 * The deprecated guild voice-region identifier.
	 */
	region: string | null;

	/**
	 * Whether the guild widget is enabled.
	 */
	widgetEnabled: boolean;

	/**
	 * The channel exposed by the guild widget.
	 */
	widgetChannelId: Snowflake | null;

	/**
	 * The name of the guild.
	 */
	name: string;

	/**
	 * The description of the guild, if present.
	 */
	description: string | null;

	/**
	 * The icon hash of the guild.
	 */
	icon?: string;

	/**
	 * The icon hash returned for a guild serialized in a template.
	 */
	iconHash: string | null;

	/**
	 * The invite splash hash.
	 */
	splash: string | null;

	/**
	 * The discovery splash hash.
	 */
	discoverySplash: string | null;

	/**
	 * The banner hash of the guild.
	 */
	banner?: string;

	/**
	 * Features enabled for the guild.
	 */
	features: GuildFeature[];

	/**
	 * The application that created the guild.
	 */
	applicationId: Snowflake | null;

	/**
	 * The guild system-channel flags.
	 */
	systemChannelFlags: GuildSystemChannelFlagsBitField;

	/**
	 * The guild vanity invite code.
	 */
	vanityURLCode: string | null;

	/**
	 * The guild's premium tier (Server Boost level).
	 */
	premiumTier: GuildPremiumTier;

	/**
	 * The number of active premium subscriptions.
	 */
	premiumSubscriptionCount: number;

	/**
	 * Whether the premium progress bar is enabled.
	 */
	premiumProgressBarEnabled: boolean;

	/**
	 * The guild's preferred locale.
	 */
	preferredLocale: Locale;

	/**
	 * The maximum number of presences supported by the guild.
	 */
	maxPresences: number | null;

	/**
	 * The maximum number of guild members.
	 */
	maxMembers: number | null;

	/**
	 * The maximum number of users in a video channel.
	 */
	maxVideoChannelUsers: number | null;

	/**
	 * The maximum number of users in a stage video channel.
	 */
	maxStageVideoChannelUsers: number | null;

	/**
	 * The approximate number of guild members.
	 */
	approximateMemberCount: number | null;

	/**
	 * The approximate number of non-offline guild members.
	 */
	approximatePresenceCount: number | null;

	/**
	 * The Student Hub type of the guild.
	 */
	hubType: GuildHubType | null;

	/**
	 * Verification level required for the guild.
	 */
	verificationLevel: GuildVerificationLevel;

	/**
	 * Default message notifications level for the guild.
	 */
	defaultMessageNotifications: GuildDefaultMessageNotifications;

	/**
	 * The explicit content filter level for the guild.
	 */
	explicitContentFilter: GuildExplicitContentFilter;

	/**
	 * The MFA level required for the guild.
	 */
	mfaLevel: GuildMFALevel;

	/**
	 * The nsfw level of the guild.
	 */
	nsfwLevel: GuildNSFWLevel;

	/**
	 * The roles in the guild.
	 */
	roles: Role[];

	/** Whether Discord currently reports this guild as unavailable. */
	unavailable: boolean;

	/**
	 * Custom emojis available in the guild.
	 */
	emojis: Emoji[];

	/**
	 * Custom stickers available in the guild.
	 */
	stickers: Sticker[];

	/**
	 * The guild welcome screen, when supplied.
	 */
	welcomeScreen: WelcomeScreen | null;

	/**
	 * Active security-incident metadata.
	 */
	incidentsData: GuildIncidentsData | null;

	/**
	 * @returns The icon URL of the guild, or undefined if the guild has no icon.
	 */
	displayIconURL(): string | undefined;

	/**
	 * @returns The banner URL of the guild, or undefined if the guild has no banner.
	 */
	displayBannerURL(): string | undefined;
};

/** The JSON-safe representation returned by {@link Guild.toJSON}. */
export type GuildJSON = SerializedStructure<Guild>;
