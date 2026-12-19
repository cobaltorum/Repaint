import type {
	APIBan,
	APIGuildIntegration,
	APIGuildIntegrationApplication,
	APIGuildOnboarding,
	APIGuildOnboardingPrompt,
	APIGuildOnboardingPromptOption,
	APIGuildPreview,
	APIGuildWelcomeScreen,
	APIGuildWelcomeScreenChannel,
	APIGuildWidget,
	APIGuildWidgetChannel,
	APIGuildWidgetMember,
	APIGuildWidgetSettings,
	APIIncidentsData,
	APIIntegrationAccount,
	RESTGetAPIGuildVanityUrlResult,
	Snowflake
} from "@discordjs/core";

import type Client from "../../Client.js";
import { transformEmoji } from "../emojis/index.js";
import { transformSticker } from "../messages/RelatedTransformers.js";
import type {
	Ban,
	GuildIncidentsData,
	GuildOnboarding,
	GuildOnboardingPrompt,
	GuildOnboardingPromptOption,
	GuildPreview,
	GuildVanityURL,
	GuildWidget,
	GuildWidgetChannel,
	GuildWidgetMember,
	GuildWidgetSettings,
	Integration,
	IntegrationAccount,
	IntegrationApplication,
	WelcomeChannel,
	WelcomeScreen
} from "./Related.js";

/**
 * Transforms a guild ban.
 *
 * @param client The client that owns the banned user.
 * @param data The raw guild ban.
 * @returns The normalized guild ban.
 */
export function transformBan(client: Client, data: APIBan): Ban {
	return {
		reason: data.reason,
		user: client.state.users.upsert(data.user.id, data.user)
	};
}

/**
 * Transforms one channel displayed on a guild welcome screen.
 *
 * @param client The client that owns the channel's emoji.
 * @param data The raw welcome-screen channel.
 * @returns The normalized welcome-screen channel.
 */
export function transformWelcomeChannel(
	client: Client,
	data: APIGuildWelcomeScreenChannel
): WelcomeChannel {
	return {
		channelId: data.channel_id,
		description: data.description,
		emoji:
			data.emoji_id || data.emoji_name
				? transformEmoji(client, {
						id: data.emoji_id,
						name: data.emoji_name
					})
				: null
	};
}

/**
 * Transforms a guild welcome screen.
 *
 * @param client The client that owns the welcome screen.
 * @param data The raw welcome screen.
 * @returns The normalized welcome screen.
 */
export function transformWelcomeScreen(client: Client, data: APIGuildWelcomeScreen): WelcomeScreen {
	return {
		description: data.description,
		welcomeChannels: data.welcome_channels.map(channel =>
			transformWelcomeChannel(client, channel)
		)
	};
}

/**
 * Transforms guild incident timestamps.
 *
 * @param data The raw incident data.
 * @returns The normalized incident data.
 */
export function transformGuildIncidentsData(data: APIIncidentsData): GuildIncidentsData {
	const dmSpamDetectedTimestamp = parseTimestamp(data.dm_spam_detected_at);
	const dmsDisabledUntilTimestamp = parseTimestamp(data.dms_disabled_until);
	const invitesDisabledUntilTimestamp = parseTimestamp(data.invites_disabled_until);
	const raidDetectedTimestamp = parseTimestamp(data.raid_detected_at);

	return {
		dmSpamDetectedTimestamp,
		dmSpamDetectedAt: toDate(dmSpamDetectedTimestamp),
		dmsDisabledUntilTimestamp,
		dmsDisabledUntil: toDate(dmsDisabledUntilTimestamp),
		invitesDisabledUntilTimestamp,
		invitesDisabledUntil: toDate(invitesDisabledUntilTimestamp),
		raidDetectedTimestamp,
		raidDetectedAt: toDate(raidDetectedTimestamp)
	};
}

/**
 * Transforms one guild onboarding prompt option.
 *
 * @param client The client that owns the option's emoji.
 * @param data The raw onboarding prompt option.
 * @param guildId The guild that owns the onboarding configuration.
 * @returns The normalized prompt option.
 */
export function transformGuildOnboardingPromptOption(
	client: Client,
	data: APIGuildOnboardingPromptOption,
	guildId: Snowflake
): GuildOnboardingPromptOption {
	return {
		id: data.id,
		title: data.title,
		description: data.description,
		emoji:
			data.emoji.id || data.emoji.name
				? transformEmoji(client, data.emoji, guildId)
				: null,
		channelIds: data.channel_ids,
		roleIds: data.role_ids
	};
}

/**
 * Transforms one guild onboarding prompt.
 *
 * @param client The client that owns the prompt.
 * @param data The raw onboarding prompt.
 * @param guildId The guild that owns the onboarding configuration.
 * @returns The normalized onboarding prompt.
 */
export function transformGuildOnboardingPrompt(
	client: Client,
	data: APIGuildOnboardingPrompt,
	guildId: Snowflake
): GuildOnboardingPrompt {
	return {
		id: data.id,
		type: data.type,
		title: data.title,
		options: data.options.map(option =>
			transformGuildOnboardingPromptOption(client, option, guildId)
		),
		required: data.required,
		singleSelect: data.single_select,
		inOnboarding: data.in_onboarding
	};
}

/**
 * Transforms a guild onboarding configuration.
 *
 * @param client The client that owns the onboarding configuration.
 * @param data The raw onboarding configuration.
 * @returns The normalized onboarding configuration.
 */
export function transformGuildOnboarding(
	client: Client,
	data: APIGuildOnboarding
): GuildOnboarding {
	return {
		guildId: data.guild_id,
		prompts: data.prompts.map(prompt =>
			transformGuildOnboardingPrompt(client, prompt, data.guild_id)
		),
		defaultChannelIds: data.default_channel_ids,
		enabled: data.enabled,
		mode: data.mode
	};
}

/**
 * Transforms a public guild preview.
 *
 * @param client The client that owns the preview.
 * @param data The raw guild preview.
 * @returns The normalized guild preview.
 */
export function transformGuildPreview(client: Client, data: APIGuildPreview): GuildPreview {
	return {
		id: data.id,
		name: data.name,
		icon: data.icon,
		splash: data.splash,
		discoverySplash: data.discovery_splash,
		emojis: data.emojis.map(emoji => transformEmoji(client, emoji, data.id)),
		features: data.features,
		approximateMemberCount: data.approximate_member_count,
		approximatePresenceCount: data.approximate_presence_count,
		description: data.description,
		stickers: data.stickers.map(sticker => transformSticker(client, sticker))
	};
}

/**
 * Transforms a guild vanity URL response.
 *
 * @param data The raw vanity URL response.
 * @returns The normalized vanity URL metadata.
 */
export function transformGuildVanityURL(data: RESTGetAPIGuildVanityUrlResult): GuildVanityURL {
	return {
		code: data.code,
		uses: data.uses
	};
}

/**
 * Transforms one channel displayed by a guild widget.
 *
 * @param data The raw widget channel.
 * @returns The normalized widget channel.
 */
export function transformGuildWidgetChannel(data: APIGuildWidgetChannel): GuildWidgetChannel {
	return {
		id: data.id,
		name: data.name,
		position: data.position
	};
}

/**
 * Transforms one member displayed by a guild widget.
 *
 * @param data The raw widget member.
 * @returns The normalized widget member.
 */
export function transformGuildWidgetMember(data: APIGuildWidgetMember): GuildWidgetMember {
	return {
		id: data.id,
		username: data.username,
		discriminator: data.discriminator,
		avatar: data.avatar,
		avatarURL: data.avatar_url,
		status: data.status,
		activity: data.activity ? { name: data.activity.name } : null
	};
}

/**
 * Transforms public guild widget data.
 *
 * @param data The raw guild widget.
 * @returns The normalized guild widget.
 */
export function transformGuildWidget(data: APIGuildWidget): GuildWidget {
	return {
		id: data.id,
		name: data.name,
		instantInvite: data.instant_invite,
		channels: data.channels.map(transformGuildWidgetChannel),
		members: data.members.map(transformGuildWidgetMember),
		presenceCount: data.presence_count
	};
}

/**
 * Transforms a guild widget configuration.
 *
 * @param data The raw widget configuration.
 * @returns The normalized widget configuration.
 */
export function transformGuildWidgetSettings(data: APIGuildWidgetSettings): GuildWidgetSettings {
	return {
		enabled: data.enabled,
		channelId: data.channel_id
	};
}

/**
 * Transforms an external integration account.
 *
 * @param data The raw integration account.
 * @returns The normalized integration account.
 */
export function transformIntegrationAccount(data: APIIntegrationAccount): IntegrationAccount {
	return {
		id: data.id,
		name: data.name
	};
}

/**
 * Transforms the application attached to a guild integration.
 *
 * @param client The client that owns the application.
 * @param data The raw integration application.
 * @returns The normalized integration application.
 */
export function transformIntegrationApplication(
	client: Client,
	data: APIGuildIntegrationApplication
): IntegrationApplication {
	return {
		id: data.id,
		name: data.name,
		icon: data.icon,
		description: data.description,
		bot: data.bot ? client.state.users.upsert(data.bot.id, data.bot) : null
	};
}

/**
 * Transforms a guild integration.
 *
 * @param client The client that owns the integration.
 * @param data The raw guild integration.
 * @returns The normalized guild integration.
 */
export function transformIntegration(client: Client, data: APIGuildIntegration): Integration {
	const syncedTimestamp = parseTimestamp(data.synced_at);

	return {
		id: data.id,
		name: data.name,
		type: data.type,
		enabled: data.enabled,
		syncing: data.syncing ?? null,
		roleId: data.role_id ?? null,
		enableEmoticons: data.enable_emoticons ?? null,
		expireBehavior: data.expire_behavior ?? null,
		expireGracePeriod: data.expire_grace_period ?? null,
		user: data.user ? client.state.users.upsert(data.user.id, data.user) : null,
		account: transformIntegrationAccount(data.account),
		syncedTimestamp,
		syncedAt: toDate(syncedTimestamp),
		subscriberCount: data.subscriber_count ?? null,
		revoked: data.revoked ?? null,
		application: data.application
			? transformIntegrationApplication(client, data.application)
			: null,
		scopes: data.scopes ?? []
	};
}

/**
 * Parses an optional ISO timestamp.
 *
 * @param value The timestamp string to parse.
 * @returns The parsed timestamp, or `null` when no timestamp was supplied.
 */
function parseTimestamp(value: string | null | undefined): number | null {
	return value == null ? null : Date.parse(value);
}

/**
 * Converts a nullable timestamp to a nullable date.
 *
 * @param value The timestamp to convert.
 * @returns The corresponding date, or `null`.
 */
function toDate(value: number | null): Date | null {
	return value === null ? null : new Date(value);
}
