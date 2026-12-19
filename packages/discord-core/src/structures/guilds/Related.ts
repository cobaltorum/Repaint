import type {
	GuildFeature,
	IntegrationExpireBehavior,
	GuildOnboardingMode,
	GuildOnboardingPromptType,
	OAuth2Scopes,
	PresenceUpdateReceiveStatus,
	Snowflake
} from "@discordjs/core";
import type { Emoji } from "../emojis/index.js";
import type { Sticker } from "../messages/index.js";
import type { User } from "../users/index.js";

/**
 * A user ban in a guild.
 */
export type Ban = {
	/**
	 * The audit reason stored for the ban.
	 */
	reason: string | null;

	/**
	 * The banned user.
	 */
	user: User;
};

/**
 * One channel featured on a guild welcome screen.
 */
export type WelcomeChannel = {
	/**
	 * The featured channel ID.
	 */
	channelId: Snowflake;

	/**
	 * The channel description.
	 */
	description: string;

	/**
	 * The emoji displayed for the channel.
	 */
	emoji: Emoji | null;
};

/**
 * A guild's welcome-screen configuration.
 */
export type WelcomeScreen = {
	/**
	 * The welcome-screen description.
	 */
	description: string | null;

	/**
	 * Channels featured on the welcome screen.
	 */
	welcomeChannels: WelcomeChannel[];
};

/**
 * Security incident timestamps for a guild.
 */
export type GuildIncidentsData = {
	/**
	 * The time at which direct-message spam was detected.
	 */
	dmSpamDetectedTimestamp: number | null;

	/**
	 * The date at which direct-message spam was detected.
	 */
	dmSpamDetectedAt: Date | null;

	/**
	 * The time until which direct messages are disabled.
	 */
	dmsDisabledUntilTimestamp: number | null;

	/**
	 * The date until which direct messages are disabled.
	 */
	dmsDisabledUntil: Date | null;

	/**
	 * The time until which invites are disabled.
	 */
	invitesDisabledUntilTimestamp: number | null;

	/**
	 * The date until which invites are disabled.
	 */
	invitesDisabledUntil: Date | null;

	/**
	 * The time at which a raid was detected.
	 */
	raidDetectedTimestamp: number | null;

	/**
	 * The date at which a raid was detected.
	 */
	raidDetectedAt: Date | null;
};

/**
 * One selectable option in a guild onboarding prompt.
 */
export type GuildOnboardingPromptOption = {
	/**
	 * The option ID.
	 */
	id: Snowflake;

	/**
	 * The option title.
	 */
	title: string;

	/**
	 * The option description.
	 */
	description: string | null;

	/**
	 * The emoji displayed with the option.
	 */
	emoji: Emoji | null;

	/**
	 * Channel IDs granted by selecting the option.
	 */
	channelIds: Snowflake[];

	/**
	 * Role IDs granted by selecting the option.
	 */
	roleIds: Snowflake[];
};

/**
 * A question displayed during guild onboarding.
 */
export type GuildOnboardingPrompt = {
	/**
	 * The prompt ID.
	 */
	id: Snowflake;

	/**
	 * The prompt type.
	 */
	type: GuildOnboardingPromptType;

	/**
	 * The prompt title.
	 */
	title: string;

	/**
	 * The selectable prompt options.
	 */
	options: GuildOnboardingPromptOption[];

	/**
	 * Whether members must answer the prompt.
	 */
	required: boolean;

	/**
	 * Whether members may select only one option.
	 */
	singleSelect: boolean;

	/**
	 * Whether the prompt appears during onboarding.
	 */
	inOnboarding: boolean;
};

/**
 * A guild's onboarding configuration.
 */
export type GuildOnboarding = {
	/**
	 * The guild containing the configuration.
	 */
	guildId: Snowflake;

	/**
	 * The onboarding prompts.
	 */
	prompts: GuildOnboardingPrompt[];

	/**
	 * Channel IDs assigned to every new member.
	 */
	defaultChannelIds: Snowflake[];

	/**
	 * Whether onboarding is enabled.
	 */
	enabled: boolean;

	/**
	 * The onboarding mode.
	 */
	mode: GuildOnboardingMode;
};

/**
 * Public information about a discoverable guild.
 */
export type GuildPreview = {
	/**
	 * The guild ID.
	 */
	id: Snowflake;

	/**
	 * The guild name.
	 */
	name: string;

	/**
	 * The guild icon hash.
	 */
	icon: string | null;

	/**
	 * The guild splash hash.
	 */
	splash: string | null;

	/**
	 * The guild discovery-splash hash.
	 */
	discoverySplash: string | null;

	/**
	 * Custom emojis available in the guild.
	 */
	emojis: Emoji[];

	/**
	 * Features enabled for the guild.
	 */
	features: GuildFeature[];

	/**
	 * The guild's approximate member count.
	 */
	approximateMemberCount: number;

	/**
	 * The guild's approximate online presence count.
	 */
	approximatePresenceCount: number;

	/**
	 * The guild description.
	 */
	description: string | null;

	/**
	 * Stickers available in the guild.
	 */
	stickers: Sticker[];
};

/**
 * A guild's vanity invite metadata.
 */
export type GuildVanityURL = {
	/**
	 * The vanity invite code.
	 */
	code: string | null;

	/**
	 * The number of times the vanity invite was used.
	 */
	uses: number;
};

/**
 * One voice channel displayed by a guild widget.
 */
export type GuildWidgetChannel = {
	/**
	 * The channel ID.
	 */
	id: Snowflake;

	/**
	 * The channel name.
	 */
	name: string;

	/**
	 * The channel sorting position.
	 */
	position: number;
};

/**
 * The activity displayed for a member in a guild widget.
 */
export type GuildWidgetMemberActivity = {
	/**
	 * The activity name.
	 */
	name: string;
};

/**
 * One online member displayed by a guild widget.
 */
export type GuildWidgetMember = {
	/**
	 * The widget-scoped member ID.
	 */
	id: string;

	/**
	 * The member username.
	 */
	username: string;

	/**
	 * The member discriminator.
	 */
	discriminator: string;

	/**
	 * The member avatar hash.
	 */
	avatar: string | null;

	/**
	 * The complete avatar URL supplied by Discord.
	 */
	avatarURL: string;

	/**
	 * The member's presence status.
	 */
	status: PresenceUpdateReceiveStatus;

	/**
	 * The member's displayed activity.
	 */
	activity: GuildWidgetMemberActivity | null;
};

/**
 * Public widget data for a guild.
 */
export type GuildWidget = {
	/**
	 * The guild ID.
	 */
	id: Snowflake;

	/**
	 * The guild name.
	 */
	name: string;

	/**
	 * An instant invite URL exposed by the widget.
	 */
	instantInvite: string | null;

	/**
	 * Voice channels shown in the widget.
	 */
	channels: GuildWidgetChannel[];

	/**
	 * Online members shown in the widget.
	 */
	members: GuildWidgetMember[];

	/**
	 * The number of online guild members.
	 */
	presenceCount: number;
};

/**
 * Configuration controlling a guild widget.
 */
export type GuildWidgetSettings = {
	/**
	 * Whether the widget is enabled.
	 */
	enabled: boolean;

	/**
	 * The channel displayed by the widget.
	 */
	channelId: Snowflake | null;
};

/**
 * The external account used by a guild integration.
 */
export type IntegrationAccount = {
	/**
	 * The external account ID.
	 */
	id: string;

	/**
	 * The external account name.
	 */
	name: string;
};

/**
 * Application information attached to a guild integration.
 */
export type IntegrationApplication = {
	/**
	 * The application ID.
	 */
	id: Snowflake;

	/**
	 * The application name.
	 */
	name: string;

	/**
	 * The application icon hash.
	 */
	icon: string | null;

	/**
	 * The application description.
	 */
	description: string;

	/**
	 * The application's bot user.
	 */
	bot: User | null;
};

/**
 * An external service integrated with a guild.
 */
export type Integration = {
	/**
	 * The integration ID.
	 */
	id: Snowflake;

	/**
	 * The integration name.
	 */
	name: string;

	/**
	 * The integration type.
	 */
	type: string;

	/**
	 * Whether the integration is enabled.
	 */
	enabled: boolean;

	/**
	 * Whether the integration is currently synchronizing.
	 */
	syncing: boolean | null;

	/**
	 * The role assigned to integration subscribers.
	 */
	roleId: Snowflake | null;

	/**
	 * Whether synchronized emoticons are enabled.
	 */
	enableEmoticons: boolean | null;

	/**
	 * The behavior applied when a subscription expires.
	 */
	expireBehavior: IntegrationExpireBehavior | null;

	/**
	 * The grace period before an expired subscription is removed.
	 */
	expireGracePeriod: number | null;

	/**
	 * The user who created the integration.
	 */
	user: User | null;

	/**
	 * The external integration account.
	 */
	account: IntegrationAccount;

	/**
	 * The time at which the integration last synchronized.
	 */
	syncedTimestamp: number | null;

	/**
	 * The date at which the integration last synchronized.
	 */
	syncedAt: Date | null;

	/**
	 * The integration's subscriber count.
	 */
	subscriberCount: number | null;

	/**
	 * Whether the integration was revoked.
	 */
	revoked: boolean | null;

	/**
	 * The integration application.
	 */
	application: IntegrationApplication | null;

	/**
	 * OAuth2 scopes granted to the integration.
	 */
	scopes: OAuth2Scopes[];
};
