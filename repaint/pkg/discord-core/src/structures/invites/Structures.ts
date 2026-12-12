import type {
	ChannelType,
	GuildFeature,
	GuildNSFWLevel,
	GuildVerificationLevel,
	InviteTargetType,
	InviteType,
	Snowflake
} from "@discordjs/core";
import type { PartialApplication } from "../applications/index.js";
import type { InviteFlagsBitField } from "../bitfields/index.js";
import type { RoleColors } from "../guilds/index.js";
import type { GuildScheduledEvent } from "../scheduled-events/index.js";
import type { User } from "../users/index.js";

/**
 * A recipient shown on a group-direct-message invite.
 */
export type InviteChannelRecipient = {
	/**
	 * The recipient's username.
	 */
	username: string;
};

/**
 * The partial channel attached to an invite.
 */
export type InviteChannel = {
	/**
	 * The channel ID.
	 */
	id: Snowflake;

	/**
	 * The channel name.
	 */
	name: string | null;

	/**
	 * The channel type.
	 */
	type: ChannelType;

	/**
	 * The channel icon hash.
	 */
	icon: string | null;

	/**
	 * Recipients shown for a group direct message.
	 */
	recipients: InviteChannelRecipient[];
};

/**
 * The partial guild attached to an invite.
 */
export type InviteGuild = {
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
	 * The guild banner hash.
	 */
	banner: string | null;

	/**
	 * The guild splash hash.
	 */
	splash: string | null;

	/**
	 * The guild description.
	 */
	description: string | null;

	/**
	 * Features enabled for the guild.
	 */
	features: GuildFeature[];

	/**
	 * The guild NSFW level.
	 */
	nsfwLevel: GuildNSFWLevel;

	/**
	 * The guild verification level.
	 */
	verificationLevel: GuildVerificationLevel;

	/**
	 * The number of active premium subscriptions.
	 */
	premiumSubscriptionCount: number | null;

	/**
	 * The guild vanity invite code.
	 */
	vanityURLCode: string | null;
};

/**
 * A role granted when an invite is accepted.
 */
export type InviteRole = {
	/**
	 * The role ID.
	 */
	id: Snowflake;

	/**
	 * The role name.
	 */
	name: string;

	/**
	 * The role colors.
	 */
	colors: RoleColors;

	/**
	 * The role icon hash.
	 */
	icon: string | null;

	/**
	 * The role unicode emoji.
	 */
	unicodeEmoji: string | null;

	/**
	 * The role position.
	 */
	position: number;
};

/**
 * An invite to a Discord channel or relationship.
 */
export type Invite = {
	/**
	 * The invite code.
	 */
	code: string;

	/**
	 * The invite type.
	 */
	type: InviteType;

	/**
	 * The partial guild attached to the invite.
	 */
	guild: InviteGuild | null;

	/**
	 * The partial channel attached to the invite.
	 */
	channel: InviteChannel | null;

	/**
	 * The user who created the invite.
	 */
	inviter: User | null;

	/**
	 * The target type for a voice-channel invite.
	 */
	targetType: InviteTargetType | null;

	/**
	 * The user targeted by the invite.
	 */
	targetUser: User | null;

	/**
	 * The application targeted by the invite.
	 */
	targetApplication: PartialApplication | null;

	/**
	 * The approximate number of online guild members.
	 */
	approximatePresenceCount: number | null;

	/**
	 * The approximate total number of guild members.
	 */
	approximateMemberCount: number | null;

	/**
	 * The invite expiration timestamp.
	 */
	expiresTimestamp: number | null;

	/**
	 * The invite expiration date.
	 */
	expiresAt: Date | null;

	/**
	 * The scheduled event associated with the invite.
	 */
	guildScheduledEvent: GuildScheduledEvent | null;

	/**
	 * The invite flags.
	 */
	flags: InviteFlagsBitField;

	/**
	 * Roles granted when the invite is accepted.
	 */
	roles: InviteRole[];

	/**
	 * The number of times the invite was used.
	 */
	uses: number | null;

	/**
	 * The maximum number of invite uses.
	 */
	maxUses: number | null;

	/**
	 * The maximum invite lifetime in seconds.
	 */
	maxAge: number | null;

	/**
	 * Whether accepting the invite grants temporary membership.
	 */
	temporary: boolean | null;

	/**
	 * The invite creation timestamp.
	 */
	createdTimestamp: number | null;

	/**
	 * The invite creation date.
	 */
	createdAt: Date | null;
};
