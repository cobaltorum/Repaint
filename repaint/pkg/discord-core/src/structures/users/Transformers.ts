import type {
	APIApplicationRoleConnection,
	APIAvatarDecorationData,
	APICollectibles,
	APIConnection,
	APINameplateData,
	APIUser,
	APIUserPrimaryGuild
} from "@discordjs/core";
import { calculateUserDefaultAvatarIndex } from "@discordjs/rest";
import { DiscordSnowflake } from "@sapphire/snowflake";

import type { User, UserJSON } from "./User.js";
import type { AvatarDecorationData } from "./AvatarDecorationData.js";
import type {
	ApplicationRoleConnection,
	PrimaryGuild,
	UserCollectibles,
	UserConnection,
	UserNameplate
} from "./Related.js";
import { UserFlagsBitField } from "../bitfields/index.js";
import {
	createStructure,
	createStructureFromJSON,
	defineCompactProperty,
	defineComputedProperty,
	defineLazyCompactProperty,
	defineStructureSerialization,
	getStructureClient,
	parseStructureJSON
} from "../Utils.js";

import type Client from "../../Client.js";

/** Shared behavior for every transformed user. */
const UserPrototype = {
	/** Returns the user's custom or default avatar URL. */
	displayAvatarURL(this: User): string {
		const client = getStructureClient(this);
		return this.avatar
			? client.rest.cdn.avatar(this.id, this.avatar)
			: client.rest.cdn.defaultAvatar(calculateUserDefaultAvatarIndex(this.id));
	},

	/** Returns the user's banner URL. */
	displayBannerURL(this: User): string | null {
		return this.banner
			? getStructureClient(this).rest.cdn.banner(this.id, this.banner)
			: null;
	},

	/** Formats the user as a Discord mention. */
	toString(this: User): string {
		return `<@${this.id}>`;
	}
};

defineComputedProperty<User, "createdTimestamp">(
	UserPrototype,
	"createdTimestamp",
	function (): number {
		return DiscordSnowflake.timestampFrom(this.id);
	}
);
defineComputedProperty<User, "createdAt">(UserPrototype, "createdAt", function (): Date {
	return new Date(this.createdTimestamp);
});
defineComputedProperty<User, "displayName">(UserPrototype, "displayName", function (): string {
	return this.globalName ?? this.username;
});
defineComputedProperty<User, "tag">(UserPrototype, "tag", function (): string {
	return this.discriminator === "0" ? this.username : `${this.username}#${this.discriminator}`;
});

defineCompactProperty(UserPrototype, "bot", false);
defineCompactProperty(UserPrototype, "system", false);
defineCompactProperty(UserPrototype, "globalName", null as string | null);
defineCompactProperty(UserPrototype, "avatar", null as string | null);
defineCompactProperty(UserPrototype, "banner", null as string | null);
defineCompactProperty(UserPrototype, "accentColor", null as number | null);
defineCompactProperty(UserPrototype, "avatarDecorationData", null as AvatarDecorationData | null);
defineCompactProperty(UserPrototype, "collectibles", null as UserCollectibles | null);
defineCompactProperty(UserPrototype, "primaryGuild", null as PrimaryGuild | null);
defineLazyCompactProperty(
	UserPrototype,
	"flags",
	() => new UserFlagsBitField(),
	value => value.bitField === 0n
);
defineCompactProperty(UserPrototype, "premiumType", null as User["premiumType"]);
defineCompactProperty(UserPrototype, "locale", null as string | null);
defineCompactProperty(UserPrototype, "verified", null as boolean | null);
defineCompactProperty(UserPrototype, "mfaEnabled", null as boolean | null);
defineCompactProperty(UserPrototype, "email", null as string | null);
defineStructureSerialization<User>(UserPrototype, [
	"id",
	"createdTimestamp",
	"createdAt",
	"bot",
	"system",
	"username",
	"displayName",
	"globalName",
	"discriminator",
	"tag",
	"avatar",
	"banner",
	"accentColor",
	"avatarDecorationData",
	"collectibles",
	"primaryGuild",
	"flags",
	"premiumType",
	"locale",
	"verified",
	"mfaEnabled",
	"email"
]);

/**
 * Transforms an APIUser object into a User object.
 *
 * @param client The client that owns the transformed user.
 * @param data The raw user returned by Discord.
 * @returns The transformed user.
 */
export function transformUser(client: Client, data: APIUser): User {
	return createStructure(UserPrototype, client, {
		id: data.id,
		bot: data.bot ?? false,
		system: data.system ?? false,
		username: data.username,
		globalName: data.global_name,
		discriminator: data.discriminator,
		avatar: data.avatar,
		banner: data.banner ?? null,
		accentColor: data.accent_color ?? null,
		avatarDecorationData: data.avatar_decoration_data
			? transformAvatarDecorationData(data.avatar_decoration_data)
			: null,
		collectibles: data.collectibles ? transformUserCollectibles(data.collectibles) : null,
		primaryGuild: data.primary_guild ? transformPrimaryGuild(data.primary_guild) : null,
		flags: new UserFlagsBitField(data.public_flags ?? data.flags ?? 0),
		premiumType: data.premium_type ?? null,
		locale: data.locale ?? null,
		verified: data.verified ?? null,
		mfaEnabled: data.mfa_enabled ?? null,
		email: data.email ?? null
	} as User);
}

/**
 * Restores a user previously produced by {@link User.toJSON}.
 *
 * @param client The client that will own the restored user.
 * @param data The serialized user data.
 * @returns The restored user structure.
 */
export function userFromJSON(client: Client, data: UserJSON | string): User {
	return createStructureFromJSON<User>(
		UserPrototype,
		client,
		parseStructureJSON(data),
		(field, value) =>
			field === "flags" ? new UserFlagsBitField(BigInt(value as string)) : value
	);
}

/**
 * Transforms the user fields that Discord optionally includes in a presence update.
 *
 * @remarks Fields absent from the payload are omitted from the returned patch.
 * Explicit `null` image values clear their normalized optional counterparts.
 *
 * @param data The partial user included in a presence payload.
 * @returns The transformed fields that can safely patch a retained user.
 */
export function transformUserPatch(data: Partial<APIUser> & Pick<APIUser, "id">): Partial<User> {
	const patch: Partial<User> = {};

	if ("bot" in data) patch.bot = data.bot ?? false;
	if ("system" in data) patch.system = data.system ?? false;
	if ("username" in data && data.username !== undefined) patch.username = data.username;
	if ("global_name" in data) patch.globalName = data.global_name ?? null;
	if ("discriminator" in data && data.discriminator !== undefined) {
		patch.discriminator = data.discriminator;
	}
	if ("avatar" in data) patch.avatar = data.avatar ?? null;
	if ("banner" in data) patch.banner = data.banner ?? null;
	if ("accent_color" in data) patch.accentColor = data.accent_color ?? null;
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
	if ("primary_guild" in data) {
		patch.primaryGuild = data.primary_guild
			? transformPrimaryGuild(data.primary_guild)
			: null;
	}
	if ("public_flags" in data || "flags" in data) {
		patch.flags = new UserFlagsBitField(data.public_flags ?? data.flags ?? 0);
	}
	if ("premium_type" in data) patch.premiumType = data.premium_type ?? null;
	if ("locale" in data) patch.locale = data.locale ?? null;
	if ("verified" in data) patch.verified = data.verified ?? null;
	if ("mfa_enabled" in data) patch.mfaEnabled = data.mfa_enabled ?? null;
	if ("email" in data) patch.email = data.email ?? null;

	return patch;
}

/**
 * Checks whether a partial gateway user contains every field required to create a user.
 *
 * @param data The potentially partial user payload.
 * @returns Whether the payload can safely be passed to {@link transformUser}.
 */
export function isCompleteUserPayload(
	data: Partial<APIUser> & Pick<APIUser, "id">
): data is APIUser {
	return (
		typeof data.username === "string" &&
		typeof data.discriminator === "string" &&
		"global_name" in data &&
		"avatar" in data
	);
}

/**
 * Transforms an APIAvatarDecorationData object into an AvatarDecorationData object.
 *
 * @param data The APIAvatarDecorationData object to transform.
 * @returns An AvatarDecorationData object.
 */
export function transformAvatarDecorationData(data: APIAvatarDecorationData): AvatarDecorationData {
	return {
		skuId: data.sku_id,
		asset: data.asset
	};
}

/**
 * Transforms the collectible profile items attached to a user.
 *
 * @param data The raw user collectibles.
 * @returns The normalized user collectibles.
 */
export function transformUserCollectibles(data: APICollectibles): UserCollectibles {
	return {
		nameplate: data.nameplate ? transformUserNameplate(data.nameplate) : null
	};
}

/**
 * Transforms a profile nameplate collectible.
 *
 * @param data The raw nameplate.
 * @returns The normalized nameplate.
 */
export function transformUserNameplate(data: APINameplateData): UserNameplate {
	return {
		skuId: data.sku_id,
		asset: data.asset,
		label: data.label,
		palette: data.palette
	};
}

/**
 * Transforms the guild identity displayed on a user's profile.
 *
 * @param data The raw primary-guild identity.
 * @returns The normalized primary-guild identity.
 */
export function transformPrimaryGuild(data: APIUserPrimaryGuild): PrimaryGuild {
	return {
		identityGuildId: data.identity_guild_id,
		identityEnabled: data.identity_enabled ?? false,
		tag: data.tag,
		badge: data.badge
	};
}

/**
 * Transforms an external account connected to a Discord user.
 *
 * @param data The raw user connection.
 * @returns The normalized user connection.
 */
export function transformUserConnection(data: APIConnection): UserConnection {
	return {
		id: data.id,
		name: data.name,
		type: data.type,
		revoked: data.revoked ?? false,
		integrations: (data.integrations ?? []).map(integration => ({
			id: integration.id ?? null,
			name: integration.name ?? null,
			type: integration.type ?? null
		})),
		verified: data.verified,
		friendSync: data.friend_sync,
		showActivity: data.show_activity,
		twoWayLink: data.two_way_link,
		visibility: data.visibility
	};
}

/**
 * Transforms an application role connection.
 *
 * @param data The raw application role connection.
 * @returns The normalized application role connection.
 */
export function transformApplicationRoleConnection(
	data: APIApplicationRoleConnection
): ApplicationRoleConnection {
	return {
		platformName: data.platform_name ?? null,
		platformUsername: data.platform_username ?? null,
		metadata: { ...data.metadata }
	};
}
