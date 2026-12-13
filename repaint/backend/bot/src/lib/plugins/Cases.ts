import {
	PluginKindDeclarationSchema,
	pluginEvidenceFields,
	pluginSignalLine
} from "@repaint/config";
import {
	DB,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionCloseReason
} from "@repaint/database";
import { Kysely, sql } from "kysely";
import { PluginCase, PluginCasePage } from "@repaint/plugins";
import { MAX_NOTICE_KEYS, pluginCaseStatus } from "@lib/detection/Transaction.js";

/**
 * What a plugin signal's line is written from.
 */
export interface LineSignal {
	/** The signal. */
	readonly id: number;

	/** Its kind. */
	readonly kind: string;

	/** The app that sent it. */
	readonly plugin_app_id: string | null;

	/** The kind's version it was made for. */
	readonly plugin_kind_version: number | null;

	/** Its stored fields. */
	readonly evidence: unknown;

	/** Its free text, where it may be read. */
	readonly content?: unknown;
}

/**
 * A plugin signal's line: as anyone may see it, and with its free text.
 */
export interface PluginLine {
	/** The line, free text hidden. */
	readonly screened: string;

	/** The line with its free text, or null where it has none. */
	readonly full: string | null;
}

/**
 * Writes plugin signals' lines from the version of the kind each was made for.
 *
 * @param database The database.
 * @param guildId The server.
 * @param signals The signals. Those not from a plugin are passed over.
 * @returns Each line, by signal.
 */
export async function readPluginLines(
	database: Kysely<DB>,
	guildId: string,
	signals: readonly LineSignal[]
): Promise<Map<number, PluginLine>> {
	const lines = new Map<number, PluginLine>();
	const made = signals.flatMap(signal =>
		signal.plugin_app_id && signal.plugin_kind_version
			? [{ ...signal, app: signal.plugin_app_id, version: signal.plugin_kind_version }]
			: []
	);

	if (!made.length) return lines;

	const rows = await database
		.selectFrom("PluginKindVersion")
		.select(["app_id", "kind", "version", "declaration"])
		.where("guild_id", "=", guildId)
		.where(eb =>
			eb.or(
				made.map(signal =>
					eb.and([
						eb("app_id", "=", signal.app),
						eb("kind", "=", signal.kind),
						eb("version", "=", signal.version)
					])
				)
			)
		)
		.execute();
	const declarations = new Map(
		rows.map(row => [`${row.app_id} ${row.kind} ${row.version}`, row.declaration])
	);

	for (const signal of made) {
		const declared = PluginKindDeclarationSchema.safeParse(
			declarations.get(`${signal.app} ${signal.kind} ${signal.version}`)
		);

		if (!declared.success) continue;

		const fields = pluginEvidenceFields(signal.evidence);
		// Free text is the signal's content, read only where content may be.
		const text = pluginEvidenceFields(signal.content);

		lines.set(signal.id, {
			screened: pluginSignalLine(declared.data, fields, false),
			full: Object.keys(text).length
				? pluginSignalLine(declared.data, { ...fields, ...text }, true)
				: null
		});
	}

	return lines;
}

/**
 * Finds the name a plugin kind was last declared with, for one no longer turned on.
 *
 * @param database The database.
 * @param guildId The server.
 * @param kind The kind.
 * @returns Its name, or null where it was never declared here or is long gone.
 */
export async function lastDeclaredLabel(
	database: Kysely<DB>,
	guildId: string,
	kind: string
): Promise<string | null> {
	const row = await database
		.selectFrom("PluginKindVersion")
		.select("declaration")
		.where("guild_id", "=", guildId)
		.where("kind", "=", kind)
		.orderBy("version", "desc")
		.limit(1)
		.executeTakeFirst();
	const declared = PluginKindDeclarationSchema.safeParse(row?.declaration);

	return declared.success ? declared.data.label : null;
}

/**
 * How many cases one page lists.
 */
export const CASE_PAGE_SIZE = 100;

/**
 * A case an app's signals are in.
 */
interface CaseRow {
	/** The case. */
	readonly id: number;

	/** Its member. */
	readonly member_id: string | null;

	/** Its status. */
	readonly status: DetectionCaseStatus;

	/** Why it closed. */
	readonly close_reason: DetectionCloseReason | null;

	/** When it last changed. */
	readonly updated_at: Date;
}

/**
 * Lists the cases an app's signals are in, by when they changed, a page at a time.
 *
 * @param database The database.
 * @param guildId The server.
 * @param appId The app.
 * @param after Where the last page ended, or null for the start.
 * @returns The page.
 */
export async function listPluginCases(
	database: Kysely<DB>,
	guildId: string,
	appId: string,
	after: string | null
): Promise<PluginCasePage> {
	const [at, id] = after?.split(".") ?? [];
	let query = holding(database, guildId, appId)
		.orderBy("case.updated_at")
		.orderBy("case.id")
		.limit(CASE_PAGE_SIZE);

	if (at && id) {
		const since = new Date(Number(at));

		query = query.where(eb =>
			eb.or([
				eb("case.updated_at", ">", since),
				eb.and([eb("case.updated_at", "=", since), eb("case.id", ">", Number(id))])
			])
		);
	}

	const rows = await query.execute();
	const last = rows.at(-1);

	return {
		cases: await describeCases(database, guildId, appId, rows),
		next: last ? `${last.updated_at.getTime()}.${last.id}` : after
	};
}

/**
 * Reads one case an app's signals are in.
 *
 * @param database The database.
 * @param guildId The server.
 * @param appId The app.
 * @param caseId The case.
 * @returns The case, or null where it holds none of the app's signals.
 */
export async function readPluginCase(
	database: Kysely<DB>,
	guildId: string,
	appId: string,
	caseId: number
): Promise<PluginCase | null> {
	const rows = await holding(database, guildId, appId).where("case.id", "=", caseId).execute();

	return (await describeCases(database, guildId, appId, rows))[0] ?? null;
}

/**
 * Selects the cases that hold an app's signals.
 *
 * @param database The database.
 * @param guildId The server.
 * @param appId The app.
 * @returns The query.
 */
function holding(database: Kysely<DB>, guildId: string, appId: string) {
	return database
		.selectFrom("DetectionCase as case")
		.select([
			"case.id",
			"case.member_id",
			"case.status",
			"case.close_reason",
			"case.updated_at"
		])
		.where("case.guild_id", "=", guildId)
		.where(eb =>
			eb.exists(
				eb
					.selectFrom("DetectionCaseSignal as link")
					.innerJoin("DetectionSignal as signal", join =>
						join
							.onRef("signal.guild_id", "=", "link.guild_id")
							.onRef("signal.id", "=", "link.signal_id")
					)
					.select("link.signal_id")
					.where("link.guild_id", "=", guildId)
					.whereRef("link.case_id", "=", "case.id")
					.where("signal.plugin_app_id", "=", appId)
			)
		);
}

/**
 * Describes cases as an app is told of them: nothing of other producers' signals, no score, flow,
 * or moderator.
 *
 * @param database The database.
 * @param guildId The server.
 * @param appId The app.
 * @param rows The cases.
 * @returns The cases.
 */
async function describeCases(
	database: Kysely<DB>,
	guildId: string,
	appId: string,
	rows: readonly CaseRow[]
): Promise<PluginCase[]> {
	if (!rows.length) return [];

	const ids = rows.map(row => row.id);
	const [links, moves] = await Promise.all([
		database
			.selectFrom("DetectionCaseSignal as link")
			.innerJoin("DetectionSignal as signal", join =>
				join
					.onRef("signal.guild_id", "=", "link.guild_id")
					.onRef("signal.id", "=", "link.signal_id")
			)
			.select(["link.case_id", "signal.idempotency_key"])
			.where("link.guild_id", "=", guildId)
			.where("link.case_id", "in", ids)
			.where("signal.plugin_app_id", "=", appId)
			.orderBy("signal.id")
			.execute(),
		database
			.selectFrom("DetectionCaseEvent")
			.select(["case_id", sql<number>`("data"->>'to_case')::int`.as("to_case")])
			.where("guild_id", "=", guildId)
			.where("case_id", "in", ids)
			.where("type", "=", DetectionCaseEventType.Moved)
			.where(sql<boolean>`"data"->>'to_case' is not null`)
			.execute()
	]);
	const movedTo = new Map(moves.map(move => [move.case_id, move.to_case]));

	return rows.map(row => {
		const keys = links
			.filter(link => link.case_id === row.id)
			.flatMap(link => link.idempotency_key ?? []);
		const to = movedTo.get(row.id);

		return {
			case: row.id,
			member: row.member_id,
			status: pluginCaseStatus(row.status, row.close_reason),
			updated_at: row.updated_at.toISOString(),
			...(to ? { to } : {}),
			keys: keys.slice(0, MAX_NOTICE_KEYS),
			...(keys.length > MAX_NOTICE_KEYS ? { more: true } : {})
		};
	});
}
