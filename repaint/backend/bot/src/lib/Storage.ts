import { Snowflake } from "@discordjs/core";
import { DB, UsageKind } from "@repaint/database";
import { Kysely, Transaction, sql } from "kysely";
import { STORAGE_QUOTA_LIMITS, StorageKind, TIER_LIMITS } from "@repaint/config";
import { database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { BotErrorManager } from "@lib/BotErrors.js";

/**
 * A database connection or an open transaction.
 */
export type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Reads a guild's usage of one store. It takes its connection as an argument, so code that runs
 * without the bot's runtime, such as detection, can use it too.
 *
 * @param executor The connection or transaction to read with.
 * @param guildId The guild.
 * @param kind The store.
 * @returns The usage, in bytes.
 */
export async function readUsage(
	executor: Executor,
	guildId: Snowflake,
	kind: UsageKind
): Promise<number> {
	const row = await executor
		.selectFrom("GuildStorageUsage")
		.select("bytes")
		.where("guild_id", "=", guildId)
		.where("kind", "=", kind)
		.executeTakeFirst();

	return row ? Number(row.bytes) : 0;
}

/**
 * Adds to or subtracts from a guild's usage of one store, never going below zero.
 *
 * @param executor The connection or transaction to write with, usually the one that wrote the data.
 * @param guildId The guild.
 * @param kind The store.
 * @param delta The bytes to add; negative to subtract.
 * @returns A promise that resolves once the usage is updated.
 */
export async function addUsage(
	executor: Executor,
	guildId: Snowflake,
	kind: UsageKind,
	delta: number
): Promise<void> {
	if (delta === 0) return;

	await executor
		.insertInto("GuildStorageUsage")
		.values({ guild_id: guildId, kind, bytes: String(Math.max(0, delta)) })
		.onConflict(conflict =>
			conflict.columns(["guild_id", "kind"]).doUpdateSet({
				bytes: sql<string>`greatest(0, "GuildStorageUsage"."bytes" + ${delta})`
			})
		)
		.execute();
}

/**
 * Tracks how many bytes each guild stores in PostgreSQL-backed stores.
 */
export class StorageUsage {
	/**
	 * Gets a guild's usage of one store.
	 *
	 * @param guildId The guild.
	 * @param kind The store.
	 * @param executor The connection or transaction to read with.
	 * @returns The usage, in bytes.
	 */
	public static get(
		guildId: Snowflake,
		kind: UsageKind,
		executor: Executor = database
	): Promise<number> {
		return readUsage(executor, guildId, kind);
	}

	/**
	 * Adds to or subtracts from a guild's usage of one store, never going below zero.
	 *
	 * @param guildId The guild.
	 * @param kind The store.
	 * @param delta The bytes to add; negative to subtract.
	 * @param executor The connection or transaction to write with, usually the one that wrote the data.
	 * @returns A promise that resolves once the usage is updated.
	 */
	public static add(
		guildId: Snowflake,
		kind: UsageKind,
		delta: number,
		executor: Executor = database
	): Promise<void> {
		return addUsage(executor, guildId, kind, delta);
	}

	/**
	 * Subtracts deleted rows' sizes from their guilds' usage.
	 *
	 * @param kind The store.
	 * @param rows The deleted rows, each with its guild and size.
	 * @param executor The connection or transaction to write with.
	 * @returns A promise that resolves once every guild's usage is updated.
	 */
	public static async subtractRows(
		kind: UsageKind,
		rows: readonly { readonly guild_id: string; readonly size: number | string }[],
		executor: Executor = database
	): Promise<void> {
		const totals = new Map<string, number>();

		for (const row of rows)
			totals.set(row.guild_id, (totals.get(row.guild_id) ?? 0) + Number(row.size));

		for (const [guildId, bytes] of totals)
			await StorageUsage.add(guildId, kind, -bytes, executor);
	}

	/**
	 * Gets the guilds whose usage of one store is at least a size.
	 *
	 * @param kind The store.
	 * @param minimumBytes The smallest usage to include.
	 * @returns Each guild's ID and usage.
	 */
	public static async atLeast(
		kind: UsageKind,
		minimumBytes: number
	): Promise<{ guildId: Snowflake; bytes: number }[]> {
		const rows = await database
			.selectFrom("GuildStorageUsage")
			.select(["guild_id", "bytes"])
			.where("kind", "=", kind)
			.where("bytes", ">=", String(minimumBytes))
			.execute();

		return rows.map(row => ({ guildId: row.guild_id, bytes: Number(row.bytes) }));
	}
}

/**
 * The shortest time between two cleanups of the same store in the same guild.
 */
const CLEANUP_DEBOUNCE_MS = 60_000;

/**
 * What one cleanup run should remove.
 */
export interface CleanupPlan {
	/**
	 * The usage, in bytes, to clean down to.
	 */
	readonly targetBytes: number;

	/**
	 * Only items created at or before this time are removed first, in milliseconds since the Unix
	 * epoch. Null means any age.
	 */
	readonly createdBefore: number | null;

	/**
	 * Whether newer items may be removed when older ones aren't enough to reach the target.
	 */
	readonly shouldBypassOverflow: boolean;
}

/**
 * What one cleanup run removed.
 */
export interface CleanupOutcome {
	/**
	 * How many items were removed.
	 */
	readonly deletedCount: number;

	/**
	 * How many bytes were freed.
	 */
	readonly freedBytes: number;

	/**
	 * The store's usage after the cleanup, in bytes.
	 */
	readonly remainingBytes: number;

	/**
	 * Whether usage reached the target.
	 */
	readonly isTargetReached: boolean;
}

/**
 * Decides when each store's cleanup rule runs, and reports cleanups and full stores.
 */
export class StorageCleanup {
	/**
	 * When each guild's store was last cleaned up, keyed by guild and store.
	 */
	private static readonly _lastRuns = new Map<string, number>();

	/**
	 * The usage at which a cleanup last failed to reach its target, keyed by guild and store. The
	 * rule doesn't run again until usage changes, so a target it can't reach isn't rescanned on
	 * every write.
	 */
	private static readonly _stuckAt = new Map<string, number>();

	/**
	 * Gets a store's quota on the guild's tier.
	 *
	 * @param config The guild's configuration.
	 * @param kind The store.
	 * @returns The quota, in bytes.
	 */
	public static quota(config: GuildConfig, kind: StorageKind): number {
		return config.limit(STORAGE_QUOTA_LIMITS[kind]);
	}

	/**
	 * Checks whether a store is full.
	 *
	 * @param config The guild's configuration.
	 * @param kind The store.
	 * @param usedBytes The store's usage.
	 * @returns Whether the usage has reached the quota.
	 */
	public static isFull(config: GuildConfig, kind: StorageKind, usedBytes: number): boolean {
		return usedBytes >= StorageCleanup.quota(config, kind);
	}

	/**
	 * Decides whether a store's cleanup rule should run now.
	 *
	 * @param config The guild's configuration.
	 * @param kind The store.
	 * @param usedBytes The store's usage.
	 * @returns What to remove, or null when the rule shouldn't run.
	 */
	public static plan(
		config: GuildConfig,
		kind: StorageKind,
		usedBytes: number
	): CleanupPlan | null {
		const rule = config.data.storage.cleanup[kind];
		const quota = StorageCleanup.quota(config, kind);
		const key = `${config.id}:${kind}`;
		const now = Date.now();

		if (!rule.enabled || usedBytes < (quota * rule.trigger_percent) / 100) return null;
		if (now - (StorageCleanup._lastRuns.get(key) ?? 0) < CLEANUP_DEBOUNCE_MS) return null;
		if (StorageCleanup._stuckAt.get(key) === usedBytes) return null;

		StorageCleanup._lastRuns.set(key, now);

		return {
			targetBytes: Math.floor((quota * rule.target_percent) / 100),
			createdBefore: rule.older_than_ms === null ? null : now - rule.older_than_ms,
			shouldBypassOverflow: rule.bypass_overflow
		};
	}

	/**
	 * Records a cleanup's outcome, so a rule that can't reach its target stops retrying until
	 * usage changes.
	 *
	 * @param config The guild's configuration.
	 * @param kind The store.
	 * @param outcome What the cleanup removed.
	 */
	public static report(config: GuildConfig, kind: StorageKind, outcome: CleanupOutcome): void {
		const key = `${config.id}:${kind}`;

		if (outcome.isTargetReached) StorageCleanup._stuckAt.delete(key);
		else StorageCleanup._stuckAt.set(key, outcome.remainingBytes);
	}

	/**
	 * Reports that a store just filled up, in the dashboard's error log.
	 *
	 * @param config The guild's configuration.
	 * @param kind The store.
	 */
	public static reportFull(config: GuildConfig, kind: StorageKind): void {
		BotErrorManager.record({
			code: "storage_full",
			guildId: config.id,
			operation: `Store new ${StorageCleanup.storeName(kind).toLowerCase()}.`
		});
	}

	/**
	 * Gets a store's name as people see it.
	 *
	 * @param kind The store.
	 * @returns The name, such as "Cached messages".
	 */
	public static storeName(kind: StorageKind): string {
		return TIER_LIMITS[STORAGE_QUOTA_LIMITS[kind]].label;
	}
}
