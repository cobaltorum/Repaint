import { TIERS, isTierId } from "@repaint/config/tiers";
import { MAX_RECORD_ID, nextId } from "@repaint/database";
import { createServerFn } from "@tanstack/react-start";
import { sql as kyselySql } from "kysely";
import { z } from "zod";

import { callerIp, requireDeveloper, requireWriting, type PanelSession } from "./Session";
import { audit, db, readSql, sql } from "./Database";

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
			readonly rows: readonly (readonly string[])[];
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
 * @returns Its text, or "NULL".
 */
function display(value: unknown): string {
	if (value === null || value === undefined) return "NULL";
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
			readonly hasConfig: boolean;
			readonly grants: Grant[];
		}> => {
			await requireDeveloper();

			const now = new Date();
			const [grants, config] = await Promise.all([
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
					.executeTakeFirst()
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

			return { tier: tierName(top), hasConfig: config !== undefined, grants: mapped };
		}
	);

/**
 * Sets a server's tier, the way the bot's `premium tier set` does: its active grants are revoked,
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
