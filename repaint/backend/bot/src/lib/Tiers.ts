import { Snowflake } from "@discordjs/core";
import {
	FREE_TIER,
	ServerLimits,
	TIERS,
	TierId,
	TierLimitKey,
	isTierId,
	resolveLimits,
	tierLimit
} from "@repaint/config";
import { TierGrant, TierGrantSource, TierKey, nextId } from "@repaint/database";
import { hashTierKey, normalizeTierKey } from "@repaint/database/keys";
import { sql } from "kysely";
import { database } from "@root/Runtime.js";

/**
 * A guild's current tier and when it may next change on its own.
 */
export interface TierState {
	/**
	 * The guild's tier.
	 */
	readonly tier: TierId;

	/**
	 * When the earliest active grant or limit override expires, in milliseconds since the epoch, or
	 * null when none expires.
	 */
	readonly validUntil: number | null;

	/**
	 * The guild's value for every limit: its tier's, raised by its active overrides.
	 */
	readonly limits: ServerLimits;
}

/**
 * Resolves server tiers from their grants, and creates, redeems, and revokes grants and keys.
 */
export class TierManager {
	/**
	 * Gets a guild's current tier: its highest grant that is neither expired nor revoked.
	 *
	 * @param guildId The guild.
	 * @returns The tier and when it may next change.
	 */
	public static async getState(guildId: Snowflake): Promise<TierState> {
		const [grants, overrides] = await Promise.all([
			TierManager.getActiveGrants(guildId),
			TierManager.getActiveOverrides(guildId)
		]);
		let tier: TierId = FREE_TIER;
		let validUntil: number | null = null;

		for (const grant of grants)
			tier = Math.max(tier, TierManager._knownTier(grant.tier)) as TierId;

		for (const { expires_at } of [...grants, ...overrides]) {
			const expiresAt = expires_at?.getTime() ?? null;
			if (expiresAt !== null && (validUntil === null || expiresAt < validUntil))
				validUntil = expiresAt;
		}

		return { tier, validUntil, limits: resolveLimits(tier, overrides) };
	}

	/**
	 * Gets a guild's limit overrides that are neither expired nor revoked.
	 *
	 * @param guildId The guild.
	 * @returns Each override's limit, value and expiry.
	 */
	public static getActiveOverrides(guildId: Snowflake) {
		return database
			.selectFrom("LimitOverride")
			.select(["key", "value", "expires_at"])
			.where("guild_id", "=", guildId)
			.where("revoked_at", "is", null)
			.where(eb =>
				eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
			)
			.execute();
	}

	/**
	 * Gets a guild's grants that are neither expired nor revoked, highest tier first.
	 *
	 * @param guildId The guild.
	 * @returns The active grants.
	 */
	public static getActiveGrants(guildId: Snowflake): Promise<TierGrant[]> {
		return database
			.selectFrom("TierGrant")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("revoked_at", "is", null)
			.where(eb =>
				eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
			)
			.orderBy("tier", "desc")
			.orderBy("created_at", "asc")
			.execute();
	}

	/**
	 * Selects the guilds that keep more of a limit than a tier allows: those on a higher tier, and
	 * those with an active override above the tier's value.
	 *
	 * @param key The limit.
	 * @param tier The tier.
	 * @returns A query of the guilds' IDs.
	 */
	public static guildsKeeping(key: TierLimitKey, tier: TierId) {
		return TierManager.guildsAbove(tier).union(
			database
				.selectFrom("LimitOverride")
				.select("guild_id")
				.where("key", "=", key)
				.where("value", ">", tierLimit(key, tier))
				.where("revoked_at", "is", null)
				.where(eb =>
					eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
				)
		);
	}

	/**
	 * Builds a query for the guilds whose tier is above the given one, for use as a subquery.
	 *
	 * @param tier The tier the guilds must be above.
	 * @returns The query, selecting `guild_id`.
	 */
	public static guildsAbove(tier: TierId) {
		return database
			.selectFrom("TierGrant")
			.select("guild_id")
			.where("tier", ">", tier)
			.where("revoked_at", "is", null)
			.where(eb =>
				eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
			);
	}

	/**
	 * Looks up a key by its text, whether or not it can still be redeemed.
	 *
	 * @param code The key, as typed.
	 * @returns The key's record, or null when no key matches.
	 */
	public static async findKey(code: string): Promise<TierKey | null> {
		const characters = normalizeTierKey(code);
		if (!characters) return null;

		const key = await database
			.selectFrom("TierKey")
			.selectAll()
			.where("code_hash", "=", hashTierKey(characters))
			.executeTakeFirst();

		return key ?? null;
	}

	/**
	 * Looks up a key that can still be redeemed.
	 *
	 * @param code The key, as typed.
	 * @returns The key's record, or null when it's unknown, revoked, or used up.
	 */
	public static async findRedeemableKey(code: string): Promise<TierKey | null> {
		const key = await TierManager.findKey(code);

		return key && TierManager.isRedeemable(key) ? key : null;
	}

	/**
	 * Checks whether a key can still be redeemed.
	 *
	 * @param key The key's record.
	 * @returns Whether it's unrevoked, still redeemable, and has redemptions left.
	 */
	public static isRedeemable(key: TierKey): boolean {
		return (
			key.revoked_at === null &&
			(key.redeemable_until === null || key.redeemable_until > new Date()) &&
			key.redemption_count < key.max_redemptions
		);
	}

	/**
	 * Redeems a key for a guild.
	 *
	 * @remarks The redemption count is raised by one conditional update, so two members redeeming
	 * a single-use key at once can't both succeed.
	 * @param code The key, as typed.
	 * @param guildId The guild receiving the tier.
	 * @param actor The member redeeming the key.
	 * @returns The new grant, or null when the key can't be used.
	 */
	public static async redeemKey(
		code: string,
		guildId: Snowflake,
		actor: Snowflake
	): Promise<TierGrant | null> {
		const characters = normalizeTierKey(code);
		if (!characters) return null;

		const grant = await database.transaction().execute(async transaction => {
			const now = new Date();
			const key = await transaction
				.updateTable("TierKey")
				.set(eb => ({ redemption_count: eb("redemption_count", "+", 1) }))
				.where("code_hash", "=", hashTierKey(characters))
				.where("revoked_at", "is", null)
				.where(eb =>
					eb.or([
						eb("redeemable_until", "is", null),
						eb("redeemable_until", ">", now)
					])
				)
				.whereRef("redemption_count", "<", "max_redemptions")
				.returningAll()
				.executeTakeFirst();

			if (!key) return null;

			const duration =
				key.grant_duration_ms === null ? null : Number(key.grant_duration_ms);

			return transaction
				.insertInto("TierGrant")
				.values({
					id: await nextId(transaction, guildId, "TierGrant"),
					guild_id: guildId,
					tier: TierManager._knownTier(key.tier),
					source: TierGrantSource.Key,
					key_id: key.id,
					granted_by: actor,
					note: key.note,
					expires_at: duration === null ? null : new Date(now.getTime() + duration)
				})
				.returningAll()
				.executeTakeFirstOrThrow();
		});

		if (grant) await TierManager._notify(guildId);
		return grant;
	}

	/**
	 * Treats a stored tier this build doesn't know as the highest one it does.
	 *
	 * @param tier The stored tier.
	 * @returns A known tier.
	 */
	private static _knownTier(tier: number): TierId {
		if (isTierId(tier)) return tier;
		return tier < FREE_TIER ? FREE_TIER : TIERS[TIERS.length - 1]!.id;
	}

	/**
	 * Tells every worker that a guild's tier changed, so cached configs reload with it.
	 *
	 * @param guildId The guild.
	 * @returns A promise that resolves once the notification is sent.
	 */
	private static async _notify(guildId: Snowflake): Promise<void> {
		await sql`SELECT pg_notify('config_updated', ${guildId})`.execute(database);
	}
}
