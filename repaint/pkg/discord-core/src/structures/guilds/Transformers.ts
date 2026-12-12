import type {
	APIGuild,
	APIGuildMember,
	APIRole,
	APIRoleColors,
	APIRoleTags,
	Snowflake
} from "@discordjs/core";
import type { Role, RoleColors, RoleJSON, RoleTags } from "./Role.js";
import type { Member, MemberJSON } from "./Member.js";
import type { Guild, GuildJSON } from "./Guild.js";
import type { PartialGuild } from "./PartialGuild.js";

import { PermissionsBitField } from "../bitfields/PermissionsBitField.js";
import {
	GuildMemberFlagsBitField,
	GuildSystemChannelFlagsBitField,
	RoleFlagsBitField
} from "../bitfields/index.js";
import { DiscordSnowflake } from "@sapphire/snowflake";
import {
	transformAvatarDecorationData,
	transformUserCollectibles,
	userFromJSON,
	type User,type AvatarDecorationData,type UserCollectibles
} from "../users/index.js";

import { transformEmoji, type Emoji } from "../emojis/index.js";
import { transformSticker } from "../messages/RelatedTransformers.js";
import type { Sticker } from "../messages/index.js";
import { resolveGuildPermissions } from "../channels/Permissions.js";
import { transformGuildIncidentsData, transformWelcomeScreen } from "./RelatedTransformers.js";
import {
	createStructure,
	createStructureFromJSON,
	defineCompactProperty,
	defineComputedProperty,
	defineLazyCompactProperty,
	defineStructureSerialization,
	defineTransformedCompactProperty,
	defineTransformedProperty,
	getStructureClient,
	parseStructureJSON,
	type Serialized
} from "../Utils.js";
import type { GuildIncidentsData, WelcomeScreen } from "./Related.js";

import type Client from "../../Client.js";

/** A serialized custom emoji nested in guild data. */
type SerializedEmoji = Serialized<Emoji>;

/** A serialized guild sticker. */
type SerializedSticker = Serialized<Sticker>;

/** A serialized welcome screen. */
type SerializedWelcomeScreen = Serialized<WelcomeScreen>;

/** Serialized guild incident timestamps. */
type SerializedGuildIncidentsData = Serialized<GuildIncidentsData>;

/** Compact timestamp storage used by every complete member payload. */
const MemberJoinedTimestamp = Symbol("memberJoinedTimestamp");

/** Shared behavior for every transformed role. */
const RolePrototype = {
	/** Returns the role icon URL. */
	displayIconURL(this: Role): string | undefined {
		return this.icon
			? getStructureClient(this).rest.cdn.roleIcon(this.id, this.icon)
			: undefined;
	},

	/** Compares this role with another role in Discord's hierarchy. */
	comparePositionTo(this: Role, role: Role): number {
		return compareRolePositions(this, role);
	},

	/** Formats the role as a Discord mention. */
	toString(this: Role): string {
		return `<@&${this.id}>`;
	}
};

defineComputedProperty<Role, "guild">(RolePrototype, "guild", function (): Guild | null {
	return getStructureClient(this).state.guilds.get(this.guildId) ?? null;
});
defineComputedProperty<Role, "createdTimestamp">(
	RolePrototype,
	"createdTimestamp",
	function (): number {
		return DiscordSnowflake.timestampFrom(this.id);
	}
);
defineComputedProperty<Role, "createdAt">(RolePrototype, "createdAt", function (): Date {
	return new Date(this.createdTimestamp);
});
defineComputedProperty<Role, "hexColor">(RolePrototype, "hexColor", function (): `#${string}` {
	return formatHexColor(this.colors.primary);
});
defineLazyCompactProperty(
	RolePrototype,
	"colors",
	() => ({ primary: 0, secondary: null, tertiary: null }),
	value => value.primary === 0 && value.secondary === null && value.tertiary === null
);
defineCompactProperty(RolePrototype, "hoist", false);
defineCompactProperty(RolePrototype, "managed", false);
defineCompactProperty(RolePrototype, "mentionable", false);
defineCompactProperty(RolePrototype, "icon", undefined as string | undefined);
defineCompactProperty(RolePrototype, "unicodeEmoji", undefined as string | undefined);
defineLazyCompactProperty(
	RolePrototype,
	"permissions",
	() => new PermissionsBitField(),
	value => value.bitField === 0n
);
defineStructureSerialization<Role>(RolePrototype, [
	"id",
	"guildId",
	"createdTimestamp",
	"createdAt",
	"name",
	"colors",
	"hexColor",
	"hoist",
	"managed",
	"mentionable",
	"icon",
	"unicodeEmoji",
	"position",
	"permissions",
	"tags",
	"flags"
]);

/** Shared behavior for every transformed guild member. */
const MemberPrototype = {
	/** Resolves the member's effective permissions in a guild channel. */
	permissionsIn(this: Member, channel: Parameters<Member["permissionsIn"]>[0]) {
		return channel.permissionsFor(this);
	},

	/** Returns the member's guild avatar or user avatar URL. */
	displayAvatarURL(this: Member): string {
		return this.avatar
			? getStructureClient(this).rest.cdn.guildMemberAvatar(
					this.guildId,
					this.id,
					this.avatar
				)
			: this.user.displayAvatarURL();
	},

	/** Returns the member's guild banner URL. */
	displayBannerURL(this: Member): string | undefined {
		return this.banner
			? getStructureClient(this).rest.cdn.guildMemberBanner(
					this.guildId,
					this.id,
					this.banner
				)
			: undefined;
	},

	/** Formats the member as a Discord user mention. */
	toString(this: Member): string {
		return `<@${this.id}>`;
	}
};

defineComputedProperty<Member, "displayName">(MemberPrototype, "displayName", function (): string {
	return this.nickname ?? this.user.displayName;
});
defineComputedProperty<Member, "highestRole">(
	MemberPrototype,
	"highestRole",
	function (): Role | null {
		return getHighestMemberRole(getStructureClient(this), this, false);
	}
);
defineComputedProperty<Member, "displayColor">(
	MemberPrototype,
	"displayColor",
	function (): number {
		return getHighestMemberRole(getStructureClient(this), this, true)?.colors.primary ?? 0;
	}
);
defineComputedProperty<Member, "displayHexColor">(
	MemberPrototype,
	"displayHexColor",
	function (): `#${string}` {
		return formatHexColor(this.displayColor);
	}
);
defineComputedProperty<Member, "permissions">(
	MemberPrototype,
	"permissions",
	function (): PermissionsBitField {
		return resolveGuildPermissions(getStructureClient(this), this.guildId, this);
	}
);
defineCompactProperty(MemberPrototype, "avatar", undefined as string | undefined);
defineCompactProperty(MemberPrototype, "banner", undefined as string | undefined);
defineCompactProperty(MemberPrototype, "avatarDecorationData", null as AvatarDecorationData | null);
defineCompactProperty(MemberPrototype, "collectibles", null as UserCollectibles | null);
defineCompactProperty(MemberPrototype, "nickname", null as string | null);
defineLazyCompactProperty(
	MemberPrototype,
	"roles",
	() => [] as Snowflake[],
	value => value.length === 0
);
defineTransformedProperty(
	MemberPrototype,
	"joinedAt",
	MemberJoinedTimestamp,
	undefined as Date | undefined,
	value => value?.getTime(),
	value => (value === undefined ? undefined : new Date(value)),
	value => value === undefined
);
defineTransformedCompactProperty(
	MemberPrototype,
	"premiumSince",
	undefined as Date | undefined,
	value => value?.getTime(),
	value => (value === undefined ? undefined : new Date(value)),
	value => value === undefined
);
defineTransformedCompactProperty(
	MemberPrototype,
	"communicationDisabledUntil",
	undefined as Date | undefined,
	value => value?.getTime(),
	value => (value === undefined ? undefined : new Date(value)),
	value => value === undefined
);
defineCompactProperty(MemberPrototype, "deaf", undefined as boolean | undefined);
defineCompactProperty(MemberPrototype, "mute", undefined as boolean | undefined);
defineCompactProperty(MemberPrototype, "pending", false);
defineLazyCompactProperty(
	MemberPrototype,
	"flags",
	() => new GuildMemberFlagsBitField(),
	value => value.bitField === 0n
);
defineStructureSerialization<Member>(MemberPrototype, [
	"id",
	"guildId",
	"user",
	"avatar",
	"banner",
	"avatarDecorationData",
	"collectibles",
	"nickname",
	"displayName",
	"roles",
	"displayColor",
	"displayHexColor",
	"joinedAt",
	"premiumSince",
	"communicationDisabledUntil",
	"deaf",
	"mute",
	"pending",
	"flags"
]);

/** Shared behavior for every transformed guild. */
const GuildPrototype = {
	/** Returns the guild icon URL. */
	displayIconURL(this: Guild): string | undefined {
		return this.icon ? getStructureClient(this).rest.cdn.icon(this.id, this.icon) : undefined;
	},

	/** Returns the guild banner URL. */
	displayBannerURL(this: Guild): string | undefined {
		return this.banner
			? getStructureClient(this).rest.cdn.banner(this.id, this.banner)
			: undefined;
	}
};

defineCompactProperty(GuildPrototype, "owner", false);
defineCompactProperty(GuildPrototype, "permissions", null as Guild["permissions"]);
defineCompactProperty(GuildPrototype, "systemChannelId", null as Guild["systemChannelId"]);
defineCompactProperty(GuildPrototype, "rulesChannelId", null as Guild["rulesChannelId"]);
defineCompactProperty(
	GuildPrototype,
	"publicUpdatesChannelId",
	null as Guild["publicUpdatesChannelId"]
);
defineCompactProperty(
	GuildPrototype,
	"safetyAlertsChannelId",
	null as Guild["safetyAlertsChannelId"]
);
defineCompactProperty(GuildPrototype, "afkChannelId", undefined as Guild["afkChannelId"]);
defineCompactProperty(GuildPrototype, "region", null as Guild["region"]);
defineCompactProperty(GuildPrototype, "widgetEnabled", false);
defineCompactProperty(GuildPrototype, "widgetChannelId", null as Guild["widgetChannelId"]);
defineCompactProperty(GuildPrototype, "description", null as Guild["description"]);
defineCompactProperty(GuildPrototype, "icon", undefined as Guild["icon"]);
defineCompactProperty(GuildPrototype, "iconHash", null as Guild["iconHash"]);
defineCompactProperty(GuildPrototype, "splash", null as Guild["splash"]);
defineCompactProperty(GuildPrototype, "discoverySplash", null as Guild["discoverySplash"]);
defineCompactProperty(GuildPrototype, "banner", undefined as Guild["banner"]);
defineLazyCompactProperty(
	GuildPrototype,
	"features",
	() => [] as Guild["features"],
	value => value.length === 0
);
defineCompactProperty(GuildPrototype, "applicationId", null as Guild["applicationId"]);
defineLazyCompactProperty(
	GuildPrototype,
	"systemChannelFlags",
	() => new GuildSystemChannelFlagsBitField(),
	value => value.bitField === 0n
);
defineCompactProperty(GuildPrototype, "vanityURLCode", null as Guild["vanityURLCode"]);
defineCompactProperty(GuildPrototype, "premiumTier", 0 as Guild["premiumTier"]);
defineCompactProperty(GuildPrototype, "premiumSubscriptionCount", 0);
defineCompactProperty(GuildPrototype, "premiumProgressBarEnabled", false);
defineCompactProperty(GuildPrototype, "maxPresences", null as Guild["maxPresences"]);
defineCompactProperty(GuildPrototype, "maxMembers", null as Guild["maxMembers"]);
defineCompactProperty(
	GuildPrototype,
	"maxVideoChannelUsers",
	null as Guild["maxVideoChannelUsers"]
);
defineCompactProperty(
	GuildPrototype,
	"maxStageVideoChannelUsers",
	null as Guild["maxStageVideoChannelUsers"]
);
defineCompactProperty(
	GuildPrototype,
	"approximateMemberCount",
	null as Guild["approximateMemberCount"]
);
defineCompactProperty(
	GuildPrototype,
	"approximatePresenceCount",
	null as Guild["approximatePresenceCount"]
);
defineCompactProperty(GuildPrototype, "hubType", null as Guild["hubType"]);
defineCompactProperty(GuildPrototype, "verificationLevel", 0 as Guild["verificationLevel"]);
defineCompactProperty(
	GuildPrototype,
	"defaultMessageNotifications",
	0 as Guild["defaultMessageNotifications"]
);
defineCompactProperty(GuildPrototype, "explicitContentFilter", 0 as Guild["explicitContentFilter"]);
defineCompactProperty(GuildPrototype, "mfaLevel", 0 as Guild["mfaLevel"]);
defineCompactProperty(GuildPrototype, "nsfwLevel", 0 as Guild["nsfwLevel"]);
defineLazyCompactProperty(
	GuildPrototype,
	"roles",
	() => [] as Guild["roles"],
	value => value.length === 0
);
defineLazyCompactProperty(
	GuildPrototype,
	"emojis",
	() => [] as Guild["emojis"],
	value => value.length === 0
);
defineLazyCompactProperty(
	GuildPrototype,
	"stickers",
	() => [] as Guild["stickers"],
	value => value.length === 0
);
defineCompactProperty(GuildPrototype, "welcomeScreen", null as Guild["welcomeScreen"]);
defineCompactProperty(GuildPrototype, "incidentsData", null as Guild["incidentsData"]);
defineStructureSerialization<Guild>(GuildPrototype, [
	"id",
	"unavailable",
	"owner",
	"ownerId",
	"permissions",
	"systemChannelId",
	"rulesChannelId",
	"publicUpdatesChannelId",
	"safetyAlertsChannelId",
	"afkChannelId",
	"afkTimeout",
	"region",
	"widgetEnabled",
	"widgetChannelId",
	"name",
	"description",
	"icon",
	"iconHash",
	"splash",
	"discoverySplash",
	"banner",
	"features",
	"applicationId",
	"systemChannelFlags",
	"vanityURLCode",
	"premiumTier",
	"premiumSubscriptionCount",
	"premiumProgressBarEnabled",
	"preferredLocale",
	"maxPresences",
	"maxMembers",
	"maxVideoChannelUsers",
	"maxStageVideoChannelUsers",
	"approximateMemberCount",
	"approximatePresenceCount",
	"hubType",
	"verificationLevel",
	"defaultMessageNotifications",
	"explicitContentFilter",
	"mfaLevel",
	"nsfwLevel",
	"roles",
	"emojis",
	"stickers",
	"welcomeScreen",
	"incidentsData"
]);
defineCompactProperty(RolePrototype, "tags", null as RoleTags | null);
defineLazyCompactProperty(
	RolePrototype,
	"flags",
	() => new RoleFlagsBitField(),
	value => value.bitField === 0n
);

/**
 * A complete guild-member payload with its owning guild ID.
 */
export type MemberPayload = Omit<APIGuildMember, "deaf" | "mute"> &
	Partial<Pick<APIGuildMember, "deaf" | "mute">> & {
		/**
		 * ID of the guild this member belongs to.
		 *
		 * @remarks Required to fetch a member via the REST API. Gateway member
		 * events always include guild_id directly, so it's safe to treat this
		 * as guaranteed.
		 */
		guild_id: Snowflake;
	};

/** Member fields supplied by an embedded payload or a gateway update. Omitted fields preserve retained state. */
export type MemberPatchPayload = Partial<MemberPayload> & Pick<MemberPayload, "guild_id" | "user">;

/**
 * A complete guild-role payload with its owning guild ID.
 */
export type RolePayload = APIRole & {
	/**
	 * ID of the guild this role belongs to.
	 *
	 * @remarks Required to fetch a role via the REST API. Gateway role events
	 * always include guild_id directly, so it's safe to treat this as guaranteed.
	 */
	guild_id: Snowflake;
};

/**
 * Transforms a MemberPayload object into a Member object.
 *
 * @param client The client that owns the transformed member.
 * @param data The raw member returned by Discord.
 * @param user The already normalized user, when the caller has processed this payload's user.
 * @returns The transformed member.
 */
export function transformMember(client: Client, data: MemberPayload, user?: User): Member {
	return createStructure(MemberPrototype, client, {
		id: data.user.id,
		guildId: data.guild_id,
		user: user ?? client.state.users.upsert(data.user.id, data.user),
		avatar: data.avatar ?? undefined,
		banner: data.banner ?? undefined,
		avatarDecorationData: data.avatar_decoration_data
			? transformAvatarDecorationData(data.avatar_decoration_data)
			: null,
		collectibles: data.collectibles ? transformUserCollectibles(data.collectibles) : null,
		nickname: data.nick ?? null,
		roles: data.roles,
		joinedAt: data.joined_at ? new Date(data.joined_at) : undefined,
		premiumSince: data.premium_since ? new Date(data.premium_since) : undefined,
		communicationDisabledUntil: data.communication_disabled_until
			? new Date(data.communication_disabled_until)
			: undefined,
		deaf: data.deaf,
		mute: data.mute,
		pending: data.pending ?? false,
		flags: new GuildMemberFlagsBitField(data.flags)
	} as Member);
}

/**
 * Restores a member previously produced by {@link Member.toJSON}.
 *
 * @param client The client that will own the restored member.
 * @param data The serialized member data.
 * @returns The restored member structure.
 */
export function memberFromJSON(client: Client, data: MemberJSON | string): Member {
	return createStructureFromJSON<Member>(
		MemberPrototype,
		client,
		parseStructureJSON(data),
		(field, value) => {
			switch (field) {
				case "user":
					return userFromJSON(client, value as MemberJSON["user"]);
				case "joinedAt":
				case "premiumSince":
				case "communicationDisabledUntil":
					return value === undefined ? undefined : new Date(value as string);
				case "flags":
					return new GuildMemberFlagsBitField(BigInt(value as string));
				default:
					return value;
			}
		}
	);
}

/**
 * Transforms the fields Discord supplies in a guild member update.
 *
 * @remarks Property-presence checks preserve cached values when Discord omits
 * optional voice or flag fields. Explicit `null` values clear their processed
 * optional counterparts.
 */
export function transformMemberPatch(client: Client, data: MemberPatchPayload): Partial<Member> {
	const patch: Partial<Member> = {
		user: client.state.users.upsert(data.user.id, data.user)
	};
	if ("nick" in data) patch.nickname = data.nick ?? null;
	if ("roles" in data) patch.roles = data.roles;
	if ("joined_at" in data)
		patch.joinedAt = data.joined_at ? new Date(data.joined_at) : undefined;
	if ("premium_since" in data)
		patch.premiumSince = data.premium_since ? new Date(data.premium_since) : undefined;
	if ("communication_disabled_until" in data)
		patch.communicationDisabledUntil = data.communication_disabled_until
			? new Date(data.communication_disabled_until)
			: undefined;
	if ("avatar" in data) patch.avatar = data.avatar ?? undefined;
	if ("banner" in data) patch.banner = data.banner ?? undefined;

	if ("avatar_decoration_data" in data) {
		patch.avatarDecorationData = data.avatar_decoration_data
			? transformAvatarDecorationData(data.avatar_decoration_data)
			: null;
	}

	if ("collectibles" in data) {
		patch.collectibles = data.collectibles
			? transformUserCollectibles(data.collectibles)
			: null;
	}

	if ("deaf" in data) patch.deaf = data.deaf;
	if ("mute" in data) patch.mute = data.mute;
	if ("pending" in data) patch.pending = data.pending;
	if ("flags" in data) patch.flags = new GuildMemberFlagsBitField(data.flags);

	return patch;
}

/**
 * Transforms an APIRole object into a Role object.
 *
 * @param client The client that owns the transformed role.
 * @param data The raw role returned by Discord.
 * @returns The transformed role.
 */
export function transformRole(client: Client, data: RolePayload): Role {
	return createStructure(RolePrototype, client, {
		id: data.id,
		guildId: data.guild_id,
		name: data.name,
		colors: transformRoleColors(data.colors),
		hoist: data.hoist,
		managed: data.managed,
		mentionable: data.mentionable,
		icon: data.icon ?? undefined,
		unicodeEmoji: data.unicode_emoji ?? undefined,
		position: data.position,
		permissions: new PermissionsBitField(BigInt(data.permissions)),
		tags: data.tags ? transformRoleTags(data.tags) : null,
		flags: new RoleFlagsBitField(data.flags)
	} as Role);
}

/**
 * Restores a role previously produced by {@link Role.toJSON}.
 *
 * @param client The client that will own the restored role.
 * @param data The serialized role data.
 * @returns The restored role structure.
 */
export function roleFromJSON(client: Client, data: RoleJSON | string): Role {
	return createStructureFromJSON<Role>(
		RolePrototype,
		client,
		parseStructureJSON(data),
		(field, value) => {
			switch (field) {
				case "permissions":
					return new PermissionsBitField(BigInt(value as string));
				case "flags":
					return new RoleFlagsBitField(BigInt(value as string));
				default:
					return value;
			}
		}
	);
}

/**
 * Finds a member's highest retained role without allocating an intermediate
 * role collection.
 *
 * @param client The client whose state contains the roles.
 * @param member The member whose roles should be resolved.
 * @param coloredOnly Whether roles without a primary color should be ignored.
 * @returns The highest matching retained role, or `null` when none is retained.
 */
function getHighestMemberRole(client: Client, member: Member, coloredOnly: boolean): Role | null {
	let highest: Role | null = null;
	const everyoneRole = client.state.roles.get(member.guildId);

	if (everyoneRole && (!coloredOnly || everyoneRole.colors.primary !== 0)) {
		highest = everyoneRole;
	}

	for (const roleId of member.roles) {
		if (roleId === member.guildId) continue;
		const role = client.state.roles.get(roleId);
		if (!role || role.guildId !== member.guildId) continue;
		if (coloredOnly && role.colors.primary === 0) continue;
		if (highest && compareRolePositions(role, highest) <= 0) continue;

		highest = role;
	}

	return highest;
}

/**
 * Compares two roles using Discord's position and snowflake tie-break rules.
 *
 * @param first The first role to compare.
 * @param second The second role to compare.
 * @returns A positive number when the first role is higher, a negative number
 * when it is lower, or zero when both roles are identical.
 */
function compareRolePositions(first: Role, second: Role): number {
	if (first.position !== second.position) return first.position - second.position;
	if (first.id === second.id) return 0;

	return BigInt(first.id) < BigInt(second.id) ? 1 : -1;
}

/**
 * Formats a packed RGB color as a six-digit hexadecimal string.
 *
 * @param color The packed RGB color.
 * @returns The color formatted as `#RRGGBB`.
 */
function formatHexColor(color: number): `#${string}` {
	return `#${color.toString(16).padStart(6, "0").toUpperCase()}`;
}

/**
 * Transforms role metadata.
 *
 * @param data The raw role tags.
 * @returns The normalized role tags.
 */
export function transformRoleTags(data: APIRoleTags): RoleTags {
	return {
		botId: data.bot_id ?? null,
		integrationId: data.integration_id ?? null,
		subscriptionListingId: data.subscription_listing_id ?? null,
		premiumSubscriber: "premium_subscriber" in data,
		availableForPurchase: "available_for_purchase" in data,
		guildConnections: "guild_connections" in data
	};
}

/**
 * Transforms an APIRoleColors object into a RoleColors object.
 *
 * @param data The APIRoleColors object to transform.
 * @returns A RoleColors object.
 */
export function transformRoleColors(data: APIRoleColors): RoleColors {
	return {
		primary: data.primary_color,
		secondary: data.secondary_color,
		tertiary: data.tertiary_color
	};
}

/**
 * Transforms an APIGuild object into a Guild object.
 *
 * @param client The client that owns the transformed guild.
 * @param data The raw guild returned by Discord.
 * @returns The transformed guild.
 */
export function transformGuild(client: Client, data: APIGuild): Guild {
	const roleIds = new Set(data.roles.map(role => role.id));
	client.state.reconcileGuildRoles(data.id, roleIds);
	return createStructure(GuildPrototype, client, {
		id: data.id,
		owner: data.owner ?? false,
		ownerId: data.owner_id,
		permissions:
			data.permissions === undefined
				? null
				: new PermissionsBitField(BigInt(data.permissions)),
		systemChannelId: data.system_channel_id ?? null,
		rulesChannelId: data.rules_channel_id ?? null,
		publicUpdatesChannelId: data.public_updates_channel_id,
		safetyAlertsChannelId: data.safety_alerts_channel_id,
		afkChannelId: data.afk_channel_id ?? undefined,
		afkTimeout: data.afk_timeout,
		region: data.region ?? null,
		widgetEnabled: data.widget_enabled ?? false,
		widgetChannelId: data.widget_channel_id ?? null,
		name: data.name,
		description: data.description ?? null,
		icon: data.icon ?? undefined,
		iconHash: data.icon_hash ?? null,
		splash: data.splash,
		discoverySplash: data.discovery_splash,
		banner: data.banner ?? undefined,
		features: data.features,
		applicationId: data.application_id,
		systemChannelFlags: new GuildSystemChannelFlagsBitField(data.system_channel_flags),
		vanityURLCode: data.vanity_url_code,
		premiumTier: data.premium_tier,
		premiumSubscriptionCount: data.premium_subscription_count ?? 0,
		premiumProgressBarEnabled: data.premium_progress_bar_enabled,
		preferredLocale: data.preferred_locale,
		maxPresences: data.max_presences ?? null,
		maxMembers: data.max_members ?? null,
		maxVideoChannelUsers: data.max_video_channel_users ?? null,
		maxStageVideoChannelUsers: data.max_stage_video_channel_users ?? null,
		approximateMemberCount: data.approximate_member_count ?? null,
		approximatePresenceCount: data.approximate_presence_count ?? null,
		hubType: data.hub_type,
		verificationLevel: data.verification_level,
		defaultMessageNotifications: data.default_message_notifications,
		explicitContentFilter: data.explicit_content_filter,
		mfaLevel: data.mfa_level,
		nsfwLevel: data.nsfw_level,
		roles: data.roles.map(role => client.state.upsertRole({ ...role, guild_id: data.id })),
		unavailable: false,
		emojis: data.emojis.map(emoji => transformEmoji(client, emoji, data.id)),
		stickers: (data.stickers ?? []).map(sticker => transformSticker(client, sticker)),
		welcomeScreen: data.welcome_screen
			? transformWelcomeScreen(client, data.welcome_screen)
			: null,
		incidentsData: data.incidents_data
			? transformGuildIncidentsData(data.incidents_data)
			: null
	} as Guild);
}

/**
 * Restores a guild previously produced by {@link Guild.toJSON}.
 *
 * @param client The client that will own the restored guild.
 * @param data The serialized guild data.
 * @returns The restored guild structure.
 */
export function guildFromJSON(client: Client, data: GuildJSON | string): Guild {
	return createStructureFromJSON<Guild>(
		GuildPrototype,
		client,
		parseStructureJSON(data),
		(field, value) => {
			switch (field) {
				case "permissions":
					return value === null
						? null
						: new PermissionsBitField(BigInt(value as string));
				case "systemChannelFlags":
					return new GuildSystemChannelFlagsBitField(BigInt(value as string));
				case "roles":
					return (value as GuildJSON["roles"]).map(role =>
						roleFromJSON(client, role)
					);
				case "emojis":
					return (value as SerializedEmoji[]).map(emoji =>
						restoreEmoji(client, emoji)
					);
				case "stickers":
					return (value as SerializedSticker[]).map(sticker => ({
						...sticker,
						user:
							sticker.user === null ? null : userFromJSON(client, sticker.user)
					}));
				case "welcomeScreen":
					return value === null
						? null
						: restoreWelcomeScreen(client, value as SerializedWelcomeScreen);
				case "incidentsData":
					return value === null
						? null
						: restoreGuildIncidentsData(value as SerializedGuildIncidentsData);
				default:
					return value;
			}
		}
	);
}

/**
 * Restores a serialized custom emoji.
 *
 * @param client The client that owns the nested user.
 * @param emoji The serialized emoji.
 * @returns The restored emoji.
 */
function restoreEmoji(client: Client, emoji: SerializedEmoji): Emoji {
	return {
		...emoji,
		user: emoji.user === null ? null : userFromJSON(client, emoji.user),
		createdAt: emoji.createdAt === null ? null : new Date(emoji.createdAt),
		toString(): string {
			if (!this.id) return this.name ?? "";
			return `<${this.animated ? "a" : ""}:${this.name ?? "_"}:${this.id}>`;
		}
	};
}

/**
 * Restores emojis nested in a serialized welcome screen.
 *
 * @param client The client that owns nested users.
 * @param welcomeScreen The serialized welcome screen.
 * @returns The restored welcome screen.
 */
function restoreWelcomeScreen(
	client: Client,
	welcomeScreen: SerializedWelcomeScreen
): WelcomeScreen {
	return {
		...welcomeScreen,
		welcomeChannels: welcomeScreen.welcomeChannels.map(channel => ({
			...channel,
			emoji: channel.emoji === null ? null : restoreEmoji(client, channel.emoji)
		}))
	};
}

/**
 * Restores dates in serialized guild incident data.
 *
 * @param incidents The serialized incident data.
 * @returns The restored incident data.
 */
function restoreGuildIncidentsData(incidents: SerializedGuildIncidentsData): GuildIncidentsData {
	return {
		...incidents,
		dmSpamDetectedAt:
			incidents.dmSpamDetectedAt === null ? null : new Date(incidents.dmSpamDetectedAt),
		dmsDisabledUntil:
			incidents.dmsDisabledUntil === null ? null : new Date(incidents.dmsDisabledUntil),
		invitesDisabledUntil:
			incidents.invitesDisabledUntil === null
				? null
				: new Date(incidents.invitesDisabledUntil),
		raidDetectedAt:
			incidents.raidDetectedAt === null ? null : new Date(incidents.raidDetectedAt)
	};
}

/**
 * Transforms guild data where only the guild ID is guaranteed.
 *
 * @param data The raw partial guild.
 * @returns The normalized partial guild.
 */
export function transformPartialGuild(
	data: Pick<APIGuild, "id"> & Partial<Omit<APIGuild, "id">>
): PartialGuild {
	return {
		id: data.id,
		name: data.name ?? null,
		icon: data.icon ?? null,
		splash: data.splash ?? null,
		discoverySplash: data.discovery_splash ?? null,
		banner: data.banner ?? null,
		description: data.description ?? null,
		features: data.features ?? [],
		verificationLevel: data.verification_level ?? null,
		vanityURLCode: data.vanity_url_code ?? null
	};
}
