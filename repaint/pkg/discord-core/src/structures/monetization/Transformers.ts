import type { APIEntitlement, APISKU, APISubscription } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { SKUFlagsBitField } from "../bitfields/index.js";
import type { Entitlement, PartialEntitlement, SKU, Subscription } from "./Structures.js";

/**
 * Transforms a complete entitlement payload.
 *
 * @param data The raw entitlement.
 * @returns The normalized entitlement.
 */
export function transformEntitlement(data: APIEntitlement): Entitlement {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);
	const startsTimestamp = data.starts_at ? Date.parse(data.starts_at) : null;
	const endsTimestamp = data.ends_at ? Date.parse(data.ends_at) : null;

	return {
		id: data.id,
		skuId: data.sku_id,
		userId: data.user_id ?? null,
		guildId: data.guild_id ?? null,
		applicationId: data.application_id,
		type: data.type,
		deleted: data.deleted,
		startsTimestamp,
		startsAt: startsTimestamp === null ? null : new Date(startsTimestamp),
		endsTimestamp,
		endsAt: endsTimestamp === null ? null : new Date(endsTimestamp),
		consumed: data.consumed ?? false,
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}

/**
 * Transforms entitlement data that only guarantees an ID.
 *
 * @param data The raw partial entitlement.
 * @returns The normalized fields Discord supplied.
 */
export function transformPartialEntitlement(
	data: Pick<APIEntitlement, "id"> & Partial<Omit<APIEntitlement, "id">>
): PartialEntitlement {
	const entitlement: PartialEntitlement = { id: data.id };

	if (data.sku_id !== undefined) entitlement.skuId = data.sku_id;
	if ("user_id" in data) entitlement.userId = data.user_id ?? null;
	if ("guild_id" in data) entitlement.guildId = data.guild_id ?? null;
	if (data.application_id !== undefined) entitlement.applicationId = data.application_id;
	if (data.type !== undefined) entitlement.type = data.type;
	if (data.deleted !== undefined) entitlement.deleted = data.deleted;
	if ("consumed" in data) entitlement.consumed = data.consumed ?? false;

	if ("starts_at" in data) {
		entitlement.startsTimestamp = data.starts_at ? Date.parse(data.starts_at) : null;
		entitlement.startsAt =
			entitlement.startsTimestamp === null ? null : new Date(entitlement.startsTimestamp);
	}

	if ("ends_at" in data) {
		entitlement.endsTimestamp = data.ends_at ? Date.parse(data.ends_at) : null;
		entitlement.endsAt =
			entitlement.endsTimestamp === null ? null : new Date(entitlement.endsTimestamp);
	}

	return entitlement;
}

/**
 * Transforms an application SKU.
 *
 * @param data The raw SKU.
 * @returns The normalized SKU.
 */
export function transformSKU(data: APISKU): SKU {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		type: data.type,
		applicationId: data.application_id,
		name: data.name,
		slug: data.slug,
		flags: new SKUFlagsBitField(data.flags),
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}

/**
 * Transforms an application subscription.
 *
 * @param data The raw subscription.
 * @returns The normalized subscription.
 */
export function transformSubscription(data: APISubscription): Subscription {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);
	const currentPeriodStartTimestamp = Date.parse(data.current_period_start);
	const currentPeriodEndTimestamp = Date.parse(data.current_period_end);
	const canceledTimestamp = data.canceled_at ? Date.parse(data.canceled_at) : null;

	return {
		id: data.id,
		userId: data.user_id,
		skuIds: data.sku_ids,
		entitlementIds: data.entitlement_ids,
		renewalSkuIds: data.renewal_sku_ids ?? [],
		status: data.status,
		currentPeriodStartTimestamp,
		currentPeriodStartsAt: new Date(currentPeriodStartTimestamp),
		currentPeriodEndTimestamp,
		currentPeriodEndsAt: new Date(currentPeriodEndTimestamp),
		country: data.country ?? null,
		canceledTimestamp,
		canceledAt: canceledTimestamp === null ? null : new Date(canceledTimestamp),
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}
