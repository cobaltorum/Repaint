import type { EntitlementType, SKUType, Snowflake, SubscriptionStatus } from "@discordjs/core";
import type { SKUFlagsBitField } from "../bitfields/index.js";

/**
 * Access granted to an application SKU.
 */
export type Entitlement = {
	/**
	 * The entitlement ID.
	 */
	id: Snowflake;

	/**
	 * The SKU that grants this entitlement.
	 */
	skuId: Snowflake;

	/**
	 * The user receiving the entitlement.
	 */
	userId: Snowflake | null;

	/**
	 * The guild receiving the entitlement.
	 */
	guildId: Snowflake | null;

	/**
	 * The parent application.
	 */
	applicationId: Snowflake;

	/**
	 * The entitlement source.
	 */
	type: EntitlementType;

	/**
	 * Whether Discord deleted the entitlement.
	 */
	deleted: boolean;

	/**
	 * The time at which the entitlement becomes valid.
	 */
	startsTimestamp: number | null;

	/**
	 * The date at which the entitlement becomes valid.
	 */
	startsAt: Date | null;

	/**
	 * The time at which the entitlement expires.
	 */
	endsTimestamp: number | null;

	/**
	 * The date at which the entitlement expires.
	 */
	endsAt: Date | null;

	/**
	 * Whether a consumable entitlement has been consumed.
	 */
	consumed: boolean;

	/**
	 * The timestamp encoded in the entitlement ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the entitlement ID.
	 */
	createdAt: Date;
};

/**
 * Entitlement data returned by endpoints that only guarantee an ID.
 */
export type PartialEntitlement = Partial<Omit<Entitlement, "id">> & {
	/**
	 * The entitlement ID.
	 */
	id: Snowflake;
};

/**
 * A purchasable Discord application product.
 */
export type SKU = {
	/**
	 * The SKU ID.
	 */
	id: Snowflake;

	/**
	 * The SKU product type.
	 */
	type: SKUType;

	/**
	 * The application that owns the SKU.
	 */
	applicationId: Snowflake;

	/**
	 * The customer-facing product name.
	 */
	name: string;

	/**
	 * The URL-safe product slug.
	 */
	slug: string;

	/**
	 * The product's availability and subscription flags.
	 */
	flags: SKUFlagsBitField;

	/**
	 * The timestamp encoded in the SKU ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the SKU ID.
	 */
	createdAt: Date;
};

/**
 * A user's subscription to one or more application SKUs.
 */
export type Subscription = {
	/**
	 * The subscription ID.
	 */
	id: Snowflake;

	/**
	 * The subscribed user.
	 */
	userId: Snowflake;

	/**
	 * The currently subscribed SKU IDs.
	 */
	skuIds: Snowflake[];

	/**
	 * The entitlement IDs granted by the subscription.
	 */
	entitlementIds: Snowflake[];

	/**
	 * The SKU IDs scheduled for renewal.
	 */
	renewalSkuIds: Snowflake[];

	/**
	 * The current subscription status.
	 */
	status: SubscriptionStatus;

	/**
	 * The beginning of the current billing period.
	 */
	currentPeriodStartTimestamp: number;

	/**
	 * The beginning date of the current billing period.
	 */
	currentPeriodStartsAt: Date;

	/**
	 * The end of the current billing period.
	 */
	currentPeriodEndTimestamp: number;

	/**
	 * The ending date of the current billing period.
	 */
	currentPeriodEndsAt: Date;

	/**
	 * The subscriber's ISO 3166-1 alpha-2 country code.
	 */
	country: string | null;

	/**
	 * The time at which the subscription was cancelled.
	 */
	canceledTimestamp: number | null;

	/**
	 * The date at which the subscription was cancelled.
	 */
	canceledAt: Date | null;

	/**
	 * The timestamp encoded in the subscription ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the subscription ID.
	 */
	createdAt: Date;
};
