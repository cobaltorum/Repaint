import {
	MAX_MESSAGE_AGE_DAYS,
	TIERS,
	TIER_LIMITS,
	hasLimitCeiling,
	isTierId,
	isTierLimitKey,
	limitCeiling
} from "@repaint/config/tiers";
import { MAX_RECORD_ID, nextId } from "@repaint/database";
import { generateTierKey, hashTierKey, normalizeTierKey } from "@repaint/database/keys";
import { createServerFn } from "@tanstack/react-start";
import { sql as kyselySql } from "kysely";
import { z } from "zod";

import { callerIp, requireDeveloper, requireWriting, type PanelSession } from "./Session";
import { checkConfig, configPaths } from "./Configs";
import { audit, db, readSql, sql } from "./Database";
import {
	BuilderQuerySchema,
	RowEditSchema,
	checkEdit,
	checkQuery,
	compileEdit,
	compileQuery,
	readable,
	resultFields,
	type ConfigPaths,
	type ResultField
} from "@/lib/Query";

import type postgres from "postgres";

/** The most rows a query's result shows. */
const MAX_ROWS = 500;

/** The longest query the console accepts, in characters. */
const MAX_QUERY_LENGTH = 100_000;

/** How long someone has to answer an erasure request, in milliseconds. */
export const ERASURE_DEADLINE_MS = 30 * 24 * 60 * 60_000;

const Snowflake = z.string().regex(/^\d{17,20}$/, "That isn't a Discord ID.");
const CsrfToken = z.string().max(64);
/** A grant's, erasure request's, or audit entry's ID. */
const RecordId = z.number().int().min(1).max(MAX_RECORD_ID);

/**
 * Where Repaint keeps data about a person, by table and column. "subject" rows are about them;
 * "actor" rows are things they did as a moderator, which servers may have reason to keep.
 */
export const PERSONAL_DATA = [
	{ table: "UserConfig", column: "id", label: "Their own settings", role: "subject" },
	{ table: "AgeConfirmation", column: "user_id", label: "Age confirmation", role: "subject" },
	{ table: "Highlight", column: "user_id", label: "Highlights", role: "subject" },
	{
		table: "HighlightChannelScope",
		column: "user_id",
		label: "Highlight channels",
		role: "subject"
	},
	{
		table: "Infraction",
		column: "target_id",
		label: "Infractions against them",
		role: "subject"
	},
	{
		table: "InfractionEvidence",
		column: "author_id",
		label: "Evidence they wrote",
		role: "subject"
	},
	{ table: "ModeratorNote", column: "target_id", label: "Notes about them", role: "subject" },
	{
		table: "BanRequest",
		column: "target_id",
		label: "Ban requests about them",
		role: "subject"
	},
	{
		table: "MessageReport",
		column: "author_id",
		label: "Reports of their messages",
		role: "subject"
	},
	{ table: "DetectionSignal", column: "member_id", label: "AI signals", role: "subject" },
	{ table: "DetectionCase", column: "member_id", label: "AI cases", role: "subject" },
	{ table: "DetectionGap", column: "member_id", label: "AI scan gaps", role: "subject" },
	{
		table: "DetectionProfile",
		column: "member_id",
		label: "Profile fingerprints",
		role: "subject"
	},
	{ table: "DetectionName", column: "member_id", label: "Name history", role: "subject" },
	{ table: "DetectionSkip", column: "member_id", label: "Skipped scans", role: "subject" },
	{
		table: "DetectionDeparture",
		column: "user_id",
		label: "Bans and kicks kept",
		role: "subject"
	},
	{ table: "BotError", column: "target_id", label: "Error log entries", role: "subject" },
	{
		table: "Infraction",
		column: "executor_id",
		label: "Infractions they issued",
		role: "actor"
	},
	{ table: "ModeratorNote", column: "author_id", label: "Notes they wrote", role: "actor" },
	{
		table: "AuditEntry",
		column: "actor_id",
		label: "Settings changes they made",
		role: "actor"
	},
	{
		table: "ModerationDay",
		column: "moderator_id",
		label: "Daily counts of their moderation",
		role: "actor"
	},
	{
		table: "CustomCommandRun",
		column: "executor_id",
		label: "Custom commands they ran",
		role: "actor"
	}
] as const;

/** One place personal data is kept, named "Table.column". */
type DataKey = `${(typeof PERSONAL_DATA)[number]["table"]}.${string}`;

/**
 * Names a place personal data is kept.
 *
 * @param entry The place.
 * @returns Its key, such as "Infraction.target_id".
 */
function dataKey(entry: (typeof PERSONAL_DATA)[number]): DataKey {
	return `${entry.table}.${entry.column}`;
}

/** What the console shows for a query. */
export type QueryResult =
	| {
			readonly status: "done";
			readonly command: string;
			readonly columns: readonly string[];
			readonly rows: readonly (readonly (string | null)[])[];
			readonly rowCount: number;
			readonly isTruncated: boolean;
			readonly elapsedMs: number;
	  }
	| { readonly status: "needs_code" }
	| { readonly status: "error"; readonly message: string };

/**
 * Turns a value from Postgres into text for the results table.
 *
 * @param value The value.
 * @returns Its text, or null.
 */
function display(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value.toISOString();
	if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
	if (typeof value === "object")
		return JSON.stringify(value, (_key, inner: unknown) =>
			typeof inner === "bigint" ? inner.toString() : inner
		);

	return String(value);
}

/**
 * Runs a query in the SQL console. Until the session unlocks writing, it runs read-only, and a
 * query that would write asks for a code instead. Every query is audited, whatever happens.
 */
export const runQuery = createServerFn({ method: "POST" })
	.validator(z.object({ query: z.string().min(1).max(MAX_QUERY_LENGTH), csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<QueryResult> => {
		const session = await requireDeveloper(data.csrfToken);
		const started = performance.now();
		const mode = session.canWrite ? "read write" : "read only";
		let result: QueryResult;

		try {
			const connection = session.canWrite ? sql() : readSql();
			const results = await connection.begin(mode, transaction =>
				transaction.unsafe(data.query).simple()
			);
			// Several statements give several results; the last one is shown.
			const last = (
				Array.isArray(results[0]) ? results.at(-1) : results
			) as postgres.RowList<postgres.Row[]>;
			const columns = last.columns?.map(column => column.name) ?? [];

			result = {
				status: "done",
				command: last.command ?? "",
				columns,
				rows: last
					.slice(0, MAX_ROWS)
					.map(row => columns.map(name => display(row[name]))),
				rowCount: last.count ?? last.length,
				isTruncated: last.length > MAX_ROWS,
				elapsedMs: Math.round(performance.now() - started)
			};
		} catch (error) {
			const code = (error as { code?: string }).code;

			// 25006: the read-only transaction refused a write.
			result =
				code === "25006"
					? { status: "needs_code" }
					: {
							status: "error",
							message: error instanceof Error ? error.message : String(error)
						};
		}

		await audit(
			actorOf(session),
			"sql",
			`${data.query}\n-- ${mode}: ${result.status === "done" ? `${result.command} ${result.rowCount}` : result.status}`,
			callerIp()
		);

		return result;
	});

/** A value in a builder result: JSON as it's stored; dates, big numbers and bytes as text. */
export type Cell =
	string | number | boolean | null | { readonly [key: string]: Cell } | readonly Cell[];

/** What the builder shows for a query. */
export type BuilderResult =
	| {
			readonly status: "done";
			readonly fields: readonly ResultField[];
			readonly rows: readonly (readonly Cell[])[];
			readonly elapsedMs: number;
	  }
	| { readonly status: "error"; readonly message: string };

/**
 * Turns a value from Postgres into one the browser can take.
 *
 * @param value The value.
 * @returns The cell.
 */
function cell(value: unknown): Cell {
	if (value === undefined) return null;
	if (value instanceof Date) return value.toISOString();
	if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
	if (typeof value === "bigint") return value.toString();

	return value as Cell;
}

/**
 * Gets the paths inside each config column, which the builder offers. They come from the config
 * schemas, which only load on the server.
 */
export const getConfigPaths = createServerFn({ method: "GET" }).handler(
	async (): Promise<ConfigPaths> => {
		await requireDeveloper();

		return configPaths();
	}
);

/**
 * Checks edits before they're applied, configs against their schemas included, without changing
 * anything.
 */
export const checkEdits = createServerFn({ method: "POST" })
	.validator(z.object({ edits: z.array(RowEditSchema).min(1).max(100), csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<readonly string[]> => {
		await requireDeveloper(data.csrfToken);

		return data.edits.flatMap(edit => checkEdit(edit, checkConfig));
	});

/**
 * Runs a query from the builder. It's checked against the catalog and compiled again here, then
 * run on the login that can only read, since it can only read anyway. Every query is audited.
 */
export const runBuilderQuery = createServerFn({ method: "POST" })
	.validator(z.object({ query: BuilderQuerySchema, csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<BuilderResult> => {
		const session = await requireDeveloper(data.csrfToken);
		const paths = configPaths();
		const problems = checkQuery(data.query, paths);

		if (problems.length) return { status: "error", message: problems.join(" ") };

		const compiled = compileQuery(data.query, paths);
		const fields = resultFields(data.query, paths);
		const started = performance.now();
		let result: BuilderResult;

		try {
			const rows = await readSql().begin("read only", transaction =>
				transaction.unsafe(
					compiled.sql,
					compiled.parameters as postgres.ParameterOrJSON<never>[]
				)
			);

			result = {
				status: "done",
				fields,
				rows: rows.map(row => fields.map(field => cell(row[field.label]))),
				elapsedMs: Math.round(performance.now() - started)
			};
		} catch (error) {
			result = {
				status: "error",
				message: error instanceof Error ? error.message : String(error)
			};
		}

		await audit(
			actorOf(session),
			"sql.builder",
			`${readable(compiled)}\n-- read only: ${result.status === "done" ? `SELECT ${result.rows.length}` : "error"}`,
			callerIp()
		);

		return result;
	});

/** What applying edits did. */
export type EditResult =
	| { readonly status: "done"; readonly rowCount: number }
	| { readonly status: "needs_code" }
	| { readonly status: "error"; readonly message: string };

/** Which tables hold configs the bot reloads when told, and the channel that tells it. */
const CONFIG_CHANNELS: Readonly<Record<string, string>> = {
	Config: "config_updated",
	UserConfig: "user_config_updated"
};

/**
 * Applies edits made in the builder's results, all in one transaction. Each must match exactly one
 * row by its whole key, or nothing is changed. Edited configs tell the bot to reload them.
 */
export const applyEdits = createServerFn({ method: "POST" })
	.validator(z.object({ edits: z.array(RowEditSchema).min(1).max(100), csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<EditResult> => {
		const session = await requireDeveloper(data.csrfToken);

		if (!session.canWrite) return { status: "needs_code" };

		const problems = data.edits.flatMap(edit => checkEdit(edit, checkConfig));

		if (problems.length) return { status: "error", message: problems.join(" ") };

		const compiled = data.edits.map(edit => compileEdit(edit));
		let result: EditResult;

		try {
			await sql().begin(async transaction => {
				for (const [index, query] of compiled.entries()) {
					const rows = await transaction.unsafe(
						query.sql,
						query.parameters as postgres.ParameterOrJSON<never>[]
					);

					if (rows.count !== 1)
						throw new Error(
							`An edit matched ${rows.count} rows instead of one, so nothing was changed.`
						);

					const edit = data.edits[index];
					const channel = edit && CONFIG_CHANNELS[edit.table];

					if (channel)
						await transaction`SELECT pg_notify(${channel}, ${String(edit.key.id)})`;
				}
			});

			result = { status: "done", rowCount: compiled.length };
		} catch (error) {
			result = {
				status: "error",
				message: error instanceof Error ? error.message : String(error)
			};
		}

		await audit(
			actorOf(session),
			"sql.edit",
			`${compiled.map(query => `${readable(query)};`).join("\n")}\n-- ${result.status === "done" ? `UPDATE ${result.rowCount}` : "error, rolled back"}`,
			callerIp()
		);

		return result;
	});

/**
 * Names the developer for the audit log.
 *
 * @param session Their session.
 * @returns Who they are.
 */
function actorOf(session: PanelSession): { readonly id: string; readonly name: string } {
	return { id: session.user.id, name: session.user.username };
}

/** A server's tier grant, as the servers page shows it. */
export interface Grant {
	readonly id: number;
	readonly tier: string;
	readonly source: string;
	readonly grantedBy: string;
	readonly note: string | null;
	readonly createdAt: string;
	readonly expiresAt: string | null;
	readonly revokedAt: string | null;
	readonly isActive: boolean;
}

/** A server's limit override, as the servers page shows it. */
export interface Override {
	readonly id: number;
	readonly key: string;
	readonly value: number;
	readonly createdBy: string;
	readonly note: string | null;
	readonly createdAt: string;
	readonly expiresAt: string | null;
	readonly revokedAt: string | null;
	readonly isActive: boolean;
}

/**
 * Names a tier.
 *
 * @param tier The tier's ID.
 * @returns Its name.
 */
function tierName(tier: number): string {
	return TIERS.find(entry => entry.id === tier)?.name ?? `Tier ${tier}`;
}

/**
 * Looks up a server's tier and every grant it's had.
 */
export const lookUpServer = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: Snowflake }))
	.handler(
		async ({
			data
		}): Promise<{
			readonly tier: string;
			readonly tierId: number;
			readonly hasConfig: boolean;
			readonly grants: Grant[];
			readonly overrides: Override[];
		}> => {
			await requireDeveloper();

			const now = new Date();
			const [grants, config, overrides] = await Promise.all([
				db()
					.selectFrom("TierGrant")
					.selectAll()
					.where("guild_id", "=", data.guildId)
					.orderBy("created_at", "desc")
					.limit(100)
					.execute(),
				db()
					.selectFrom("Config")
					.select("id")
					.where("id", "=", data.guildId)
					.executeTakeFirst(),
				db()
					.selectFrom("LimitOverride")
					.selectAll()
					.where("guild_id", "=", data.guildId)
					.orderBy("created_at", "desc")
					.limit(100)
					.execute()
			]);
			const mapped = grants.map(grant => ({
				id: grant.id,
				tier: tierName(grant.tier),
				source: grant.source,
				grantedBy: grant.granted_by,
				note: grant.note,
				createdAt: grant.created_at.toISOString(),
				expiresAt: grant.expires_at?.toISOString() ?? null,
				revokedAt: grant.revoked_at?.toISOString() ?? null,
				isActive:
					grant.revoked_at === null &&
					(grant.expires_at === null || grant.expires_at > now)
			}));
			const top = grants
				.filter((_grant, index) => mapped[index]!.isActive)
				.reduce(
					(highest, grant) => Math.max(highest, grant.tier),
					TIERS[0].id as number
				);

			return {
				tier: tierName(top),
				tierId: top,
				hasConfig: config !== undefined,
				grants: mapped,
				overrides: overrides.map(override => ({
					id: override.id,
					key: override.key,
					value: override.value,
					createdBy: override.created_by,
					note: override.note,
					createdAt: override.created_at.toISOString(),
					expiresAt: override.expires_at?.toISOString() ?? null,
					revokedAt: override.revoked_at?.toISOString() ?? null,
					isActive:
						override.revoked_at === null &&
						(override.expires_at === null || override.expires_at > now)
				}))
			};
		}
	);

/**
 * Sets a server's tier: its active grants are revoked,
 * a manual grant is added (none for Swatch), and the bot is told so cached configs reload.
 */
export const setServerTier = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: Snowflake,
			tier: z.number().int(),
			days: z.number().int().min(1).max(3_650).nullable(),
			note: z.string().max(500),
			csrfToken: CsrfToken
		})
	)
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		if (!isTierId(data.tier)) throw new Error("That tier doesn't exist.");

		const now = new Date();

		await db()
			.transaction()
			.execute(async transaction => {
				await transaction
					.updateTable("TierGrant")
					.set({ revoked_at: now })
					.where("guild_id", "=", data.guildId)
					.where("revoked_at", "is", null)
					.execute();

				if (data.tier !== TIERS[0].id)
					await transaction
						.insertInto("TierGrant")
						.values({
							id: await nextId(transaction, data.guildId, "TierGrant"),
							guild_id: data.guildId,
							tier: data.tier,
							source: "Manual",
							granted_by: session.user.id,
							note: data.note || null,
							expires_at: data.days
								? new Date(now.getTime() + data.days * 86_400_000)
								: null
						})
						.execute();

				await kyselySql`SELECT pg_notify('config_updated', ${data.guildId})`.execute(
					transaction
				);
			});

		await audit(
			actorOf(session),
			"tier.set",
			`${data.guildId} set to ${tierName(data.tier)}${data.days ? ` for ${data.days} days` : ""}.${data.note ? ` Note: ${data.note}` : ""}`,
			callerIp()
		);
	});

/**
 * Revokes one tier grant.
 */
export const revokeGrant = createServerFn({ method: "POST" })
	.validator(z.object({ guildId: Snowflake, grantId: RecordId, csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		const grant = await db()
			.updateTable("TierGrant")
			.set({ revoked_at: new Date() })
			.where("guild_id", "=", data.guildId)
			.where("id", "=", data.grantId)
			.where("revoked_at", "is", null)
			.returning(["guild_id", "tier"])
			.executeTakeFirst();

		if (!grant) throw new Error("That grant is already revoked.");

		await kyselySql`SELECT pg_notify('config_updated', ${grant.guild_id})`.execute(db());
		await audit(
			actorOf(session),
			"tier.revoke",
			`Revoked ${tierName(grant.tier)} grant ${data.grantId} on ${grant.guild_id}.`,
			callerIp()
		);
	});

/**
 * Raises one of a server's limits, replacing the developer override it had for that limit, and
 * tells the bot so cached configs reload.
 */
export const setLimitOverride = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: Snowflake,
			key: z.string().refine(isTierLimitKey, "That limit doesn't exist."),
			value: z.number().positive().finite(),
			days: z.number().int().min(1).max(3_650).nullable(),
			note: z.string().max(500),
			csrfToken: CsrfToken
		})
	)
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		// Discord's rules on storing message content cap it, whatever the plan.
		if (data.key === "message_age_days" && data.value > MAX_MESSAGE_AGE_DAYS)
			throw new Error(
				`Messages can't be cached for more than ${MAX_MESSAGE_AGE_DAYS} days.`
			);

		// A config can't hold more than the ceiling, so a higher raise would never take effect.
		if (hasLimitCeiling(data.key) && data.value > limitCeiling(data.key))
			throw new Error(
				`${TIER_LIMITS[data.key].label} can't be raised above ${limitCeiling(data.key).toLocaleString("en-US")}.`
			);

		const now = new Date();

		await db()
			.transaction()
			.execute(async transaction => {
				await transaction
					.updateTable("LimitOverride")
					.set({ revoked_at: now })
					.where("guild_id", "=", data.guildId)
					.where("key", "=", data.key)
					.where("source", "=", "Developer")
					.where("revoked_at", "is", null)
					.execute();

				await transaction
					.insertInto("LimitOverride")
					.values({
						guild_id: data.guildId,
						key: data.key,
						value: data.value,
						source: "Developer",
						created_by: session.user.id,
						note: data.note || null,
						expires_at: data.days
							? new Date(now.getTime() + data.days * 86_400_000)
							: null
					})
					.execute();

				await kyselySql`SELECT pg_notify('config_updated', ${data.guildId})`.execute(
					transaction
				);
			});

		await audit(
			actorOf(session),
			"limit.set",
			`${data.guildId} ${data.key} raised to ${data.value}${data.days ? ` for ${data.days} days` : ""}.${data.note ? ` Note: ${data.note}` : ""}`,
			callerIp()
		);
	});

/**
 * Revokes one limit override.
 */
export const revokeLimitOverride = createServerFn({ method: "POST" })
	.validator(z.object({ guildId: Snowflake, overrideId: RecordId, csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		const override = await db()
			.updateTable("LimitOverride")
			.set({ revoked_at: new Date() })
			.where("guild_id", "=", data.guildId)
			.where("id", "=", data.overrideId)
			.where("revoked_at", "is", null)
			.returning(["guild_id", "key"])
			.executeTakeFirst();

		if (!override) throw new Error("That override is already revoked.");

		await kyselySql`SELECT pg_notify('config_updated', ${override.guild_id})`.execute(db());
		await audit(
			actorOf(session),
			"limit.revoke",
			`Revoked the ${TIER_LIMITS[override.key as keyof typeof TIER_LIMITS]?.label ?? override.key} override ${data.overrideId} on ${override.guild_id}.`,
			callerIp()
		);
	});

/** A key, as the keys page shows it. */
export interface Key {
	readonly id: number;
	readonly tier: string;
	readonly days: number | null;
	readonly uses: number;
	readonly maxUses: number;
	readonly createdBy: string;
	readonly note: string | null;
	readonly createdAt: string;
	readonly revokedAt: string | null;
	readonly isRedeemable: boolean;
}

/**
 * Lists the newest keys, or the one key that matches a typed key.
 */
export const listKeys = createServerFn({ method: "GET" })
	.validator(z.object({ code: z.string().max(64).optional() }))
	.handler(async ({ data }): Promise<{ readonly keys: Key[]; readonly isSearch: boolean }> => {
		await requireDeveloper();

		const characters = data.code ? normalizeTierKey(data.code) : null;
		if (data.code && !characters) return { keys: [], isSearch: true };

		const now = new Date();
		const keys = await db()
			.selectFrom("TierKey")
			.selectAll()
			.$if(characters !== null, query =>
				query.where("code_hash", "=", hashTierKey(characters!))
			)
			.orderBy("created_at", "desc")
			.limit(100)
			.execute();

		return {
			isSearch: characters !== null,
			keys: keys.map(key => ({
				id: key.id,
				tier: tierName(key.tier),
				days:
					key.grant_duration_ms === null
						? null
						: Math.round(Number(key.grant_duration_ms) / 86_400_000),
				uses: key.redemption_count,
				maxUses: key.max_redemptions,
				createdBy: key.created_by,
				note: key.note,
				createdAt: key.created_at.toISOString(),
				revokedAt: key.revoked_at?.toISOString() ?? null,
				isRedeemable:
					key.revoked_at === null &&
					(key.redeemable_until === null || key.redeemable_until > now) &&
					key.redemption_count < key.max_redemptions
			}))
		};
	});

/**
 * Creates a key that grants a plan when redeemed. The key is returned once; only its hash is kept.
 */
export const createKey = createServerFn({ method: "POST" })
	.validator(
		z.object({
			tier: z.number().int(),
			days: z.number().int().min(1).max(3_650).nullable(),
			uses: z.number().int().min(1).max(1_000),
			note: z.string().max(500),
			csrfToken: CsrfToken
		})
	)
	.handler(async ({ data }): Promise<{ readonly code: string }> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		if (!isTierId(data.tier) || data.tier === TIERS[0].id)
			throw new Error("Keys can only grant a paid plan.");

		const { code, hash } = generateTierKey();

		await db()
			.insertInto("TierKey")
			.values({
				code_hash: hash,
				tier: data.tier,
				grant_duration_ms: data.days === null ? null : String(data.days * 86_400_000),
				max_redemptions: data.uses,
				created_by: session.user.id,
				note: data.note || null
			})
			.execute();

		await audit(
			actorOf(session),
			"key.create",
			`Created a ${tierName(data.tier)} key${data.days ? ` for ${data.days} days` : ", permanent"}, ${data.uses} ${data.uses === 1 ? "use" : "uses"}.${data.note ? ` Note: ${data.note}` : ""}`,
			callerIp()
		);

		return { code };
	});

/**
 * Revokes a key so it can't be redeemed again. Grants already made from it stay.
 */
export const revokeKey = createServerFn({ method: "POST" })
	.validator(z.object({ keyId: RecordId, csrfToken: CsrfToken }))
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		const key = await db()
			.updateTable("TierKey")
			.set({ revoked_at: new Date() })
			.where("id", "=", data.keyId)
			.where("revoked_at", "is", null)
			.returning(["id", "tier"])
			.executeTakeFirst();

		if (!key) throw new Error("That key is already revoked.");

		await audit(
			actorOf(session),
			"key.revoke",
			`Revoked ${tierName(key.tier)} key ${key.id}.`,
			callerIp()
		);
	});

/** An erasure request, as the list shows it. */
export interface ErasureSummary {
	readonly id: number;
	readonly userId: string;
	readonly username: string;
	readonly status: string;
	readonly createdAt: string;
	readonly dueAt: string;
	readonly resolvedAt: string | null;
}

/**
 * Lists erasure requests: every pending one, soonest deadline first, then the latest resolved.
 */
export const listErasures = createServerFn({ method: "GET" }).handler(
	async (): Promise<ErasureSummary[]> => {
		await requireDeveloper();

		const rows = await db()
			.selectFrom("ErasureRequest")
			.selectAll()
			.orderBy(kyselySql`status = 'Pending'`, "desc")
			.orderBy(kyselySql`CASE WHEN status = 'Pending' THEN due_at END`, "asc")
			.orderBy("resolved_at", "desc")
			.limit(200)
			.execute();

		return rows.map(row => ({
			id: row.id,
			userId: row.user_id,
			username: row.username,
			status: row.status,
			createdAt: row.created_at.toISOString(),
			dueAt: row.due_at.toISOString(),
			resolvedAt: row.resolved_at?.toISOString() ?? null
		}));
	}
);

/** One erasure request, with what Repaint holds about the person. */
export interface ErasureDetails extends ErasureSummary {
	readonly note: string | null;
	readonly resolvedBy: string | null;
	readonly resolution: string | null;
	readonly data: readonly {
		readonly key: string;
		readonly label: string;
		readonly role: "subject" | "actor";
		readonly rows: number;
	}[];
}

/**
 * Opens an erasure request, counting the rows held about the person in each place.
 */
export const getErasure = createServerFn({ method: "GET" })
	.validator(z.object({ id: RecordId }))
	.handler(async ({ data }): Promise<ErasureDetails> => {
		await requireDeveloper();

		const request = await db()
			.selectFrom("ErasureRequest")
			.selectAll()
			.where("id", "=", data.id)
			.executeTakeFirst();

		if (!request) throw new Error("That request doesn't exist.");

		const counts = await Promise.all(
			PERSONAL_DATA.map(async entry => {
				const [row] =
					await sql()`SELECT count(*)::int AS rows FROM ${sql()(entry.table)} WHERE ${sql()(entry.column)} = ${request.user_id}`;

				return {
					key: dataKey(entry),
					label: entry.label,
					role: entry.role,
					rows: (row?.rows as number | undefined) ?? 0
				};
			})
		);

		return {
			id: request.id,
			userId: request.user_id,
			username: request.username,
			status: request.status,
			createdAt: request.created_at.toISOString(),
			dueAt: request.due_at.toISOString(),
			resolvedAt: request.resolved_at?.toISOString() ?? null,
			note: request.note,
			resolvedBy: request.resolved_by,
			resolution: request.resolution,
			data: counts
		};
	});

/**
 * Resolves an erasure request: erases the chosen data in one transaction, or declines with a
 * reason. Either way the request records what was done, and so does the audit log.
 */
export const resolveErasure = createServerFn({ method: "POST" })
	.validator(
		z.discriminatedUnion("decision", [
			z.object({
				decision: z.literal("erase"),
				id: RecordId,
				keys: z.array(z.string().max(64)).max(PERSONAL_DATA.length),
				csrfToken: CsrfToken
			}),
			z.object({
				decision: z.literal("decline"),
				id: RecordId,
				reason: z.string().min(1).max(2_000),
				csrfToken: CsrfToken
			})
		])
	)
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);
		requireWriting(session);

		const request = await db()
			.selectFrom("ErasureRequest")
			.select(["user_id", "status"])
			.where("id", "=", data.id)
			.executeTakeFirst();

		if (!request) throw new Error("That request doesn't exist.");
		if (request.status !== "Pending") throw new Error("That request is already resolved.");

		let resolution: string;

		if (data.decision === "erase") {
			// Only places on the list can be erased; nothing from the browser reaches the query.
			const chosen = PERSONAL_DATA.filter(entry => data.keys.includes(dataKey(entry)));
			const erased = await sql().begin(async transaction => {
				const lines: string[] = [];
				const erases = (table: string, column: string) =>
					chosen.some(entry => entry.table === table && entry.column === column);

				// The bot deletes files left without evidence. These go even where the server
				// chose to keep files.
				if (erases("InfractionEvidence", "author_id"))
					await transaction`
						UPDATE "EvidenceMessage" AS message SET erase = true, retry_at = now()
						FROM "InfractionEvidence" AS evidence
						WHERE evidence.guild_id = message.guild_id
							AND evidence.message_id = message.message_id
							AND evidence.author_id = ${request.user_id}`;

				for (const column of ["target_id", "executor_id"])
					if (erases("Infraction", column))
						await transaction`
							UPDATE "EvidenceMessage" AS message SET erase = true, retry_at = now()
							FROM "Infraction" AS infraction
							WHERE infraction.guild_id = message.guild_id
								AND infraction.id = message.infraction_id
								AND infraction.${transaction(column)} = ${request.user_id}`;

				for (const entry of chosen) {
					const deleted =
						await transaction`DELETE FROM ${transaction(entry.table)} WHERE ${transaction(entry.column)} = ${request.user_id}`;
					lines.push(`${entry.label}: ${deleted.count}`);
				}

				return lines;
			});

			resolution = erased.length
				? `Erased. ${erased.join("; ")}.`
				: "Erased. Nothing was held.";
		} else {
			resolution = `Declined. ${data.reason}`;
		}

		await db()
			.updateTable("ErasureRequest")
			.set({
				status: data.decision === "erase" ? "Completed" : "Declined",
				resolved_at: new Date(),
				resolved_by: session.user.id,
				resolution
			})
			.where("id", "=", data.id)
			.execute();

		await audit(
			actorOf(session),
			`erasure.${data.decision}`,
			`${data.id}: ${resolution}`,
			callerIp()
		);
	});

/** One audit log entry, as the audit page shows it. */
export interface AuditRow {
	readonly id: number;
	readonly actor: string;
	readonly action: string;
	readonly detail: string;
	readonly ip: string | null;
	readonly createdAt: string;
}

/**
 * Lists the audit log, newest first, a page at a time.
 */
export const listAudit = createServerFn({ method: "GET" })
	.validator(
		z.object({
			before: z.string().datetime().nullable(),
			action: z.string().max(64).nullable()
		})
	)
	.handler(async ({ data }): Promise<AuditRow[]> => {
		await requireDeveloper();

		let query = db()
			.selectFrom("DevAuditEntry")
			.selectAll()
			.orderBy("created_at", "desc")
			.limit(100);

		if (data.before) query = query.where("created_at", "<", new Date(data.before));
		if (data.action) query = query.where("action", "like", `${data.action}%`);

		const rows = await query.execute();

		return rows.map(row => ({
			id: row.id,
			actor: row.actor_name ?? row.actor_id ?? "Someone else",
			action: row.action,
			detail: row.detail,
			ip: row.ip,
			createdAt: row.created_at.toISOString()
		}));
	});

/** The overview's figures. */
export interface Overview {
	readonly pendingErasures: number;
	readonly overdueErasures: number;
	readonly nextDueAt: string | null;
	readonly paidServers: number;
	readonly configuredServers: number;
	readonly actionsToday: number;
	readonly refusedSignIns: number;
}

/**
 * Gathers the overview's figures.
 */
export const getOverview = createServerFn({ method: "GET" }).handler(
	async (): Promise<Overview> => {
		await requireDeveloper();

		const now = new Date();
		const dayAgo = new Date(now.getTime() - 86_400_000);
		const [erasures, paid, configured, actions, refused] = await Promise.all([
			db()
				.selectFrom("ErasureRequest")
				.select([
					kyselySql<number>`count(*)::int`.as("pending"),
					kyselySql<number>`count(*) FILTER (WHERE due_at < now())::int`.as(
						"overdue"
					),
					kyselySql<Date | null>`min(due_at)`.as("next")
				])
				.where("status", "=", "Pending")
				.executeTakeFirstOrThrow(),
			db()
				.selectFrom("TierGrant")
				.select(kyselySql<number>`count(DISTINCT guild_id)::int`.as("count"))
				.where("revoked_at", "is", null)
				.where("tier", ">", TIERS[0].id)
				.where(eb => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
				.executeTakeFirstOrThrow(),
			db()
				.selectFrom("Config")
				.select(kyselySql<number>`count(*)::int`.as("count"))
				.executeTakeFirstOrThrow(),
			db()
				.selectFrom("DevAuditEntry")
				.select(kyselySql<number>`count(*)::int`.as("count"))
				.where("created_at", ">", dayAgo)
				.executeTakeFirstOrThrow(),
			db()
				.selectFrom("DevAuditEntry")
				.select(kyselySql<number>`count(*)::int`.as("count"))
				.where("action", "=", "sign_in.refused")
				.where("created_at", ">", dayAgo)
				.executeTakeFirstOrThrow()
		]);

		return {
			pendingErasures: erasures.pending,
			overdueErasures: erasures.overdue,
			nextDueAt: erasures.next ? new Date(erasures.next).toISOString() : null,
			paidServers: paid.count,
			configuredServers: configured.count,
			actionsToday: actions.count,
			refusedSignIns: refused.count
		};
	}
);
