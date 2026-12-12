import type {
	APIExtendedInvite,
	APIInvite,
	APIInviteChannel,
	APIInviteGuild,
	APIInviteRole
} from "@discordjs/core";
import type Client from "../../Client.js";
import { transformPartialApplication } from "../applications/index.js";
import { InviteFlagsBitField } from "../bitfields/index.js";
import { transformRoleColors } from "../guilds/index.js";
import { transformGuildScheduledEvent } from "../scheduled-events/index.js";
import type { Invite, InviteChannel, InviteGuild, InviteRole } from "./Structures.js";

/**
 * The invite payload accepted by the invite transformer.
 */
export type InvitePayload = APIInvite &
	Partial<Pick<APIExtendedInvite, "created_at" | "max_age" | "max_uses" | "temporary" | "uses">>;

/**
 * Transforms the partial channel attached to an invite.
 *
 * @param data The raw invite channel.
 * @returns The normalized invite channel.
 */
export function transformInviteChannel(data: APIInviteChannel): InviteChannel {
	return {
		id: data.id,
		name: data.name,
		type: data.type,
		icon: data.icon ?? null,
		recipients: (data.recipients ?? []).map(recipient => ({
			username: recipient.username
		}))
	};
}

/**
 * Transforms the partial guild attached to an invite.
 *
 * @param data The raw invite guild.
 * @returns The normalized invite guild.
 */
export function transformInviteGuild(data: APIInviteGuild): InviteGuild {
	return {
		id: data.id,
		name: data.name,
		icon: data.icon,
		banner: data.banner,
		splash: data.splash,
		description: data.description,
		features: data.features,
		nsfwLevel: data.nsfw_level,
		verificationLevel: data.verification_level,
		premiumSubscriptionCount: data.premium_subscription_count ?? null,
		vanityURLCode: data.vanity_url_code
	};
}

/**
 * Transforms a role granted by an invite.
 *
 * @param data The raw invite role.
 * @returns The normalized invite role.
 */
export function transformInviteRole(data: APIInviteRole): InviteRole {
	return {
		id: data.id,
		name: data.name,
		colors: transformRoleColors(data.colors),
		icon: data.icon,
		unicodeEmoji: data.unicode_emoji,
		position: data.position
	};
}

/**
 * Transforms a Discord invite.
 *
 * @param client The client that owns the invite.
 * @param data The raw invite.
 * @returns The normalized invite.
 */
export function transformInvite(client: Client, data: InvitePayload): Invite {
	const expiresTimestamp = data.expires_at ? Date.parse(data.expires_at) : null;
	const createdTimestamp = data.created_at ? Date.parse(data.created_at) : null;
	const targetApplication = data.target_application?.id
		? transformPartialApplication(client, {
				...data.target_application,
				id: data.target_application.id
			})
		: null;

	return {
		code: data.code,
		type: data.type,
		guild: data.guild ? transformInviteGuild(data.guild) : null,
		channel: data.channel ? transformInviteChannel(data.channel) : null,
		inviter: data.inviter ? client.state.users.upsert(data.inviter.id, data.inviter) : null,
		targetType: data.target_type ?? null,
		targetUser: data.target_user
			? client.state.users.upsert(data.target_user.id, data.target_user)
			: null,
		targetApplication,
		approximatePresenceCount: data.approximate_presence_count ?? null,
		approximateMemberCount: data.approximate_member_count ?? null,
		expiresTimestamp,
		expiresAt: expiresTimestamp === null ? null : new Date(expiresTimestamp),
		guildScheduledEvent: data.guild_scheduled_event
			? transformGuildScheduledEvent(client, data.guild_scheduled_event)
			: null,
		flags: new InviteFlagsBitField(data.flags ?? 0),
		roles: (data.roles ?? []).map(transformInviteRole),
		uses: data.uses ?? null,
		maxUses: data.max_uses ?? null,
		maxAge: data.max_age ?? null,
		temporary: data.temporary ?? null,
		createdTimestamp,
		createdAt: createdTimestamp === null ? null : new Date(createdTimestamp)
	};
}
