import { createHash, randomBytes } from "node:crypto";
import { Snowflake } from "@discordjs/core";
import { FREE_TIER, TIERS, TierId, isTierId } from "@repaint/config";
import { TierGrant, TierGrantSource, TierKey, nextId } from "@repaint/database";
import { sql } from "kysely";
import { database } from "@root/Runtime.js";

/**
 * The Crockford base32 alphabet, which leaves out I, L, O, and U.
 */
const KEY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * How many characters a key has, not counting its prefix and dashes. 20 characters carry 100 bits.
 */
const KEY_LENGTH = 20;

/**
 * How many characters each dash-separated group of a key has.
 */
const KEY_GROUP_LENGTH = 5;

/**
 * The text every key starts with.
 */
const KEY_PREFIX = "REPAINT";

/**
 * A guild's current tier and when it may next change on its own.
 */
export interface TierState {
	/**
	 * The guild's tier.
	 */
	readonly tier: TierId;

	/**
	 * When the earliest active grant expires, in milliseconds since the epoch, or null when no
	 * active grant expires.
	 */
	readonly validUntil: number | null;
}

/**
 * The settings of a key being created.
 */
export interface CreateKeyOptions {
	/**
	 * The tier the key grants.
	 */
	readonly tier: TierId;

	/**
	 * How long the grant lasts after redemption, in milliseconds, or null for a permanent grant.
	 */
	readonly durationMs: number | null;

	/**
	 * How many times the key can be redeemed.
	 */
	readonly maxRedemptions: number;

	/**
	 * The developer creating the key.
	 */
	readonly createdBy: Snowflake;

	/**
	 * A note shown when the key is looked up.
	 */
	readonly note: string | null;
}

/**
 * The settings of a grant being created.
 */
export interface GrantOptions {
	/**
	 * The guild receiving the tier.
	 */
	readonly guildId: Snowflake;

	/**
	 * The tier granted.
	 */
	readonly tier: TierId;

	/**
	 * Where the grant came from.
	 */
	readonly source: TierGrantSource;

	/**
	 * The developer or member responsible.
	 */
	readonly grantedBy: Snowflake;

	/**
	 * When the grant ends, or null when it's permanent.
	 */
	readonly expiresAt: Date | null;

	/**
	 * The key redeemed, when the grant came from one.
	 */
	readonly keyId?: number | null;

	/**
	 * A note shown with the grant.
	 */
	readonly note?: string | null;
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
		const grants = await TierManager.getActiveGrants(guildId);
		let tier: TierId = FREE_TIER;
		let validUntil: number | null = null;

		for (const grant of grants) {
			tier = Math.max(tier, TierManager._knownTier(grant.tier)) as TierId;

			const expiresAt = grant.expires_at?.getTime() ?? null;
			if (expiresAt !== null && (validUntil === null || expiresAt < validUntil))
				validUntil = expiresAt;
		}

		return { tier, validUntil };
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
	 * Gets the guilds among a set whose tier is at least the given one.
	 *
	 * @param tier The lowest tier to include.
	 * @returns The guilds' IDs.
	 */
	public static async guildsAtLeast(tier: TierId): Promise<Set<Snowflake>> {
		const rows = await database
			.selectFrom("TierGrant")
			.select("guild_id")
			.distinct()
			.where("tier", ">=", tier)
			.where("revoked_at", "is", null)
			.where(eb =>
				eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
			)
			.execute();

		return new Set(rows.map(row => row.guild_id));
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
	 * Gives a guild a tier.
	 *
	 * @param options The guild, tier, source, and expiry.
	 * @returns The new grant.
	 */
	public static async grant(options: GrantOptions): Promise<TierGrant> {
		const grant = await database
			.insertInto("TierGrant")
			.values({
				id: await nextId(database, options.guildId, "TierGrant"),
				guild_id: options.guildId,
				tier: options.tier,
				source: options.source,
				key_id: options.keyId ?? null,
				granted_by: options.grantedBy,
				note: options.note ?? null,
				expires_at: options.expiresAt
			})
			.returningAll()
			.executeTakeFirstOrThrow();

		await TierManager._notify(options.guildId);
		return grant;
	}

	/**
	 * Revokes a grant.
	 *
	 * @param guildId The grant's server.
	 * @param grantId The grant.
	 * @returns The revoked grant, or null when it didn't exist or was already revoked.
	 */
	public static async revokeGrant(guildId: string, grantId: number): Promise<TierGrant | null> {
		const grant = await database
			.updateTable("TierGrant")
			.set({ revoked_at: new Date() })
			.where("guild_id", "=", guildId)
			.where("id", "=", grantId)
			.where("revoked_at", "is", null)
			.returningAll()
			.executeTakeFirst();

		if (grant) await TierManager._notify(grant.guild_id);
		return grant ?? null;
	}

	/**
	 * Revokes every active grant a guild has, returning it to the free tier.
	 *
	 * @param guildId The guild.
	 * @returns The revoked grants.
	 */
	public static async revokeActiveGrants(guildId: Snowflake): Promise<TierGrant[]> {
		const grants = await database
			.updateTable("TierGrant")
			.set({ revoked_at: new Date() })
			.where("guild_id", "=", guildId)
			.where("revoked_at", "is", null)
			.where(eb =>
				eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
			)
			.returningAll()
			.execute();

		if (grants.length) await TierManager._notify(guildId);
		return grants;
	}

	/**
	 * Creates a key. The key itself is returned once and never stored; only its hash is.
	 *
	 * @param options The tier, duration, redemption count, and note.
	 * @returns The key to hand out, and its stored record.
	 */
	public static async createKey(
		options: CreateKeyOptions
	): Promise<{ code: string; key: TierKey }> {
		const characters = TierManager._randomKeyCharacters();
		const key = await database
			.insertInto("TierKey")
			.values({
				code_hash: TierManager._hash(characters),
				tier: options.tier,
				grant_duration_ms:
					options.durationMs === null ? null : String(options.durationMs),
				max_redemptions: options.maxRedemptions,
				created_by: options.createdBy,
				note: options.note
			})
			.returningAll()
			.executeTakeFirstOrThrow();

		return { code: TierManager._format(characters), key };
	}

	/**
	 * Looks up a key by its text, whether or not it can still be redeemed.
	 *
	 * @param code The key, as typed.
	 * @returns The key's record, or null when no key matches.
	 */
	public static async findKey(code: string): Promise<TierKey | null> {
		const characters = TierManager.normalizeKey(code);
		if (!characters) return null;

		const key = await database
			.selectFrom("TierKey")
			.selectAll()
			.where("code_hash", "=", TierManager._hash(characters))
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
	 * Revokes a key so it can't be redeemed again. Grants already made from it stay.
	 *
	 * @param code The key, as typed.
	 * @returns The revoked key, or null when no unrevoked key matches.
	 */
	public static async revokeKey(code: string): Promise<TierKey | null> {
		const characters = TierManager.normalizeKey(code);
		if (!characters) return null;

		const key = await database
			.updateTable("TierKey")
			.set({ revoked_at: new Date() })
			.where("code_hash", "=", TierManager._hash(characters))
			.where("revoked_at", "is", null)
			.returningAll()
			.executeTakeFirst();

		return key ?? null;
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
		const characters = TierManager.normalizeKey(code);
		if (!characters) return null;

		const grant = await database.transaction().execute(async transaction => {
			const now = new Date();
			const key = await transaction
				.updateTable("TierKey")
				.set(eb => ({ redemption_count: eb("redemption_count", "+", 1) }))
				.where("code_hash", "=", TierManager._hash(characters))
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
	 * Normalizes a typed key: uppercases it, drops the prefix, dashes, and spaces, and reads
	 * look-alike letters as the digits they stand for.
	 *
	 * @param code The key, as typed.
	 * @returns The key's characters, or null when it can't be a key.
	 */
	public static normalizeKey(code: string): string | null {
		let characters = code.toUpperCase().replace(/[\s-]/g, "");

		// The prefix goes first: "REPAINT" holds an O and an I, which would otherwise become digits.
		if (characters.startsWith(KEY_PREFIX)) characters = characters.slice(KEY_PREFIX.length);
		characters = characters.replace(/[IL]/g, "1").replace(/O/g, "0");
		if (characters.length !== KEY_LENGTH) return null;
		if ([...characters].some(character => !KEY_ALPHABET.includes(character))) return null;

		return characters;
	}

	/**
	 * Draws a key's characters from a secure random source.
	 *
	 * @returns The characters, without the prefix or dashes.
	 */
	private static _randomKeyCharacters(): string {
		const bytes = randomBytes(KEY_LENGTH);
		let characters = "";

		// 256 is a multiple of the 32-character alphabet, so every character is equally likely.
		for (const byte of bytes) characters += KEY_ALPHABET[byte % KEY_ALPHABET.length];

		return characters;
	}

	/**
	 * Formats a key's characters for people, such as "REPAINT-ABCDE-FGHJK-MNPQR-STVWX".
	 *
	 * @param characters The key's characters.
	 * @returns The formatted key.
	 */
	private static _format(characters: string): string {
		const groups: string[] = [];

		for (let index = 0; index < characters.length; index += KEY_GROUP_LENGTH)
			groups.push(characters.slice(index, index + KEY_GROUP_LENGTH));

		return [KEY_PREFIX, ...groups].join("-");
	}

	/**
	 * Hashes a key's characters for storage and lookup.
	 *
	 * @param characters The normalized key.
	 * @returns The SHA-256 hash, as hex.
	 */
	private static _hash(characters: string): string {
		return createHash("sha256").update(characters).digest("hex");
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
