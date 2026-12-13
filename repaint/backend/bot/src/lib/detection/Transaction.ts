import {
	DB,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionCloseReason,
	UsageKind
} from "@repaint/database";
import { PluginCaseStatus, PluginNoticeEvent, PluginNoticePayload } from "@repaint/plugins";
import { Transaction, sql, RawBuilder } from "kysely";
import { addUsage, readUsage } from "@lib/Storage.js";
import { DetectionDependencies } from "@lib/detection/Types.js";
import CaseTotals from "@lib/detection/Totals.js";

/**
 * The most retry keys a case's answer or notice lists.
 */
export const MAX_NOTICE_KEYS = 50;

/**
 * The most notices a server holds waiting. The oldest past it are dropped.
 */
export const MAX_WAITING_NOTICES = 1_000;

/**
 * A change to a case in this transaction that plugin apps hear of.
 */
export interface CaseChange {
	/** The case. */
	readonly caseId: number;

	/** The history entry's ID. */
	readonly eventId: number;

	/** What happened. */
	readonly type: DetectionCaseEventType;

	/** The case's status after it. */
	readonly status: DetectionCaseStatus;

	/** The history entry's details. */
	readonly data: Readonly<Record<string, unknown>>;
}

/**
 * The changes apps hear of.
 */
const HEARD: ReadonlySet<DetectionCaseEventType> = new Set([
	DetectionCaseEventType.Opened,
	DetectionCaseEventType.SignalAttached,
	DetectionCaseEventType.StatusChanged,
	DetectionCaseEventType.Moved
]);

/**
 * The notice each closed status sends.
 */
const CLOSED_EVENTS: Record<Exclude<PluginCaseStatus, "open">, PluginNoticeEvent> = {
	confirmed: "confirmed",
	dismissed: "dismissed",
	closed_by_flow: "closed_by_flow",
	expired: "expired",
	moved: "moved"
};

/**
 * Checks whether apps hear of a kind of change.
 *
 * @param type The change.
 * @returns Whether they do.
 */
export function isHeardChange(type: DetectionCaseEventType): boolean {
	return HEARD.has(type);
}

/**
 * Says where a case stands, as an app is told.
 *
 * @param status Its status.
 * @param closeReason Why it closed.
 * @returns The status.
 */
export function pluginCaseStatus(
	status: DetectionCaseStatus,
	closeReason: DetectionCloseReason | null
): PluginCaseStatus {
	switch (status) {
		case DetectionCaseStatus.Open:
			return "open";
		case DetectionCaseStatus.Confirmed:
			return "confirmed";
		case DetectionCaseStatus.Dismissed:
			return "dismissed";
		case DetectionCaseStatus.Expired:
			return "expired";
		default:
			return closeReason === DetectionCloseReason.Routed ? "moved" : "closed_by_flow";
	}
}

/**
 * Queues notices of a transaction's case changes for every app with a webhook whose signals are
 * in the case. A case's move says everything: where it went, in place of a closing and an opening.
 *
 * @param trx The transaction.
 * @param guildId The server.
 * @param now The transaction's time.
 * @param changes The changes.
 * @returns How many waiting notices were dropped as past the most held.
 */
export async function writeNotices(
	trx: Transaction<DB>,
	guildId: string,
	now: Date,
	changes: readonly CaseChange[]
): Promise<number> {
	const webhooks = await trx
		.selectFrom("PluginWebhook")
		.select("app_id")
		.where("guild_id", "=", guildId)
		.execute();

	if (!webhooks.length) return 0;

	const apps = webhooks.map(row => row.app_id);
	const caseIds = [...new Set(changes.map(change => change.caseId))];
	const links = await trx
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select(["link.case_id", "signal.id", "signal.plugin_app_id", "signal.idempotency_key"])
		.where("link.guild_id", "=", guildId)
		.where("link.case_id", "in", caseIds)
		.where("signal.plugin_app_id", "in", apps)
		.orderBy("signal.id")
		.execute();

	if (!links.length) return 0;

	const cases = await trx
		.selectFrom("DetectionCase")
		.select(["id", "member_id", "status", "close_reason"])
		.where("guild_id", "=", guildId)
		.where("id", "in", caseIds)
		.execute();
	const byId = new Map(cases.map(row => [row.id, row]));
	const attached = new Set(
		changes
			.filter(change => change.type === DetectionCaseEventType.SignalAttached)
			.map(change => `${change.caseId} ${idOf(change.data.signal_id)}`)
	);
	const moves = changes.flatMap(change => {
		const to = idOf(change.data.to_case);

		return change.type === DetectionCaseEventType.Moved && to ? [{ change, to }] : [];
	});
	const arrivals = new Map(moves.map(({ change, to }) => [to, change.caseId]));
	const rows: { app: string; payload: PluginNoticePayload }[] = [];

	for (const caseId of caseIds) {
		const row = byId.get(caseId);

		if (!row) continue;

		const mine = changes.filter(change => change.caseId === caseId);
		const closed = mine.findLast(
			change => change.type === DetectionCaseEventType.StatusChanged
		);
		const move = moves.find(({ change }) => change.caseId === caseId);
		const status = pluginCaseStatus(row.status, row.close_reason);

		for (const app of apps) {
			const theirs = links.filter(
				link => link.case_id === caseId && link.plugin_app_id === app
			);

			if (!theirs.length) continue;

			const joined = theirs.every(link => attached.has(`${caseId} ${link.id}`));
			const keys = theirs.flatMap(link => link.idempotency_key ?? []);
			const notice = (
				change: CaseChange,
				event: PluginNoticeEvent,
				more: Partial<PluginNoticePayload> = {}
			) =>
				rows.push({
					app,
					payload: {
						id: change.eventId,
						event,
						case: caseId,
						member: row.member_id,
						status,
						at: now.toISOString(),
						keys: keys.slice(0, MAX_NOTICE_KEYS),
						...(keys.length > MAX_NOTICE_KEYS ? { more: true } : {}),
						...more
					}
				});

			if (move) notice(move.change, "moved", { to: move.to });
			else if (closed && status !== "open") notice(closed, CLOSED_EVENTS[status]);
			// The case it came from told of the move.
			else if (joined && !arrivedWith(links, arrivals.get(caseId), app)) {
				const first = mine.find(change => change.type !== DetectionCaseEventType.Moved);

				if (first) notice(first, "opened");
			}
		}
	}

	if (!rows.length) return 0;

	await trx
		.insertInto("PluginNotice")
		.values(
			rows.map(({ app, payload }) => ({
				guild_id: guildId,
				id: payload.id,
				app_id: app,
				payload: sql`${JSON.stringify(payload)}::text::jsonb`,
				attempts: 0,
				next_at: now,
				created_at: now
			}))
		)
		.onConflict(conflict => conflict.columns(["guild_id", "app_id", "id"]).doNothing())
		.execute();

	const over = await trx
		.selectFrom("PluginNotice")
		.select(["app_id", "id"])
		.where("guild_id", "=", guildId)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.offset(MAX_WAITING_NOTICES)
		.execute();

	for (const notice of over)
		await trx
			.deleteFrom("PluginNotice")
			.where("guild_id", "=", guildId)
			.where("app_id", "=", notice.app_id)
			.where("id", "=", notice.id)
			.execute();

	return over.length;
}

/**
 * Reads a history detail that holds a record's ID.
 *
 * @param value The detail.
 * @returns The ID, or null.
 */
function idOf(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/**
 * Checks whether a case came from one the app's signals were in, so that case's move told of it.
 *
 * @param links The cases' signals.
 * @param from The case it moved from.
 * @param app The app.
 * @returns Whether it did.
 */
function arrivedWith(
	links: readonly { case_id: number; plugin_app_id: string | null }[],
	from: number | undefined,
	app: string
): boolean {
	return (
		from !== undefined &&
		links.some(link => link.case_id === from && link.plugin_app_id === app)
	);
}

/**
 * One transaction over one server's detection data.
 */
export interface GuildTransaction {
	/** The database, clock, and signal kinds. */
	readonly dependencies: DetectionDependencies;

	/** The open transaction. */
	readonly trx: Transaction<DB>;

	/** The server. */
	readonly guildId: string;

	/** The time every change in the transaction is made at. */
	readonly now: Date;

	/** The bytes the detection store uses, including this transaction's changes. */
	usedBytes: number;

	/** The changes to the daily totals, written as the transaction ends. */
	readonly totals: CaseTotals;

	/** The case changes plugin apps hear of, queued as the transaction ends. */
	readonly changes: CaseChange[];
}

/**
 * Runs work on one server's detection data. A server-wide lock keeps workers from changing it at
 * the same time, so "one open case per subject", the open case limit, and storage accounting hold
 * however many workers there are. Other servers aren't blocked.
 *
 * @param dependencies The database and clock.
 * @param guildId The server.
 * @param work The work.
 * @returns The work's result, once committed.
 */
export async function runForGuild<Result>(
	dependencies: DetectionDependencies,
	guildId: string,
	work: (transaction: GuildTransaction) => Promise<Result>
): Promise<Result> {
	// Asked before the transaction, so reading settings never waits on a connection while holding
	// one.
	const keepsTotals = (await dependencies.keepsTotals?.(guildId)) ?? true;

	let dropped = 0;
	const outcome = await dependencies.database.transaction().execute(async trx => {
		await sql`select pg_advisory_xact_lock(hashtextextended(${`detection:${guildId}`}, 0))`.execute(
			trx
		);

		const startBytes = await readUsage(trx, guildId, UsageKind.Detection);
		const transaction: GuildTransaction = {
			dependencies,
			trx,
			guildId,
			now: dependencies.now(),
			usedBytes: startBytes,
			totals: new CaseTotals(),
			changes: []
		};
		const result = await work(transaction);

		// Totals are small and bounded by flows and days, so a full store doesn't stop them.
		if (keepsTotals && !transaction.totals.isEmpty)
			transaction.usedBytes += await transaction.totals.write(trx, guildId);

		// Read now, when every case has the signals it's going to have.
		if (transaction.changes.length)
			dropped = await writeNotices(trx, guildId, transaction.now, transaction.changes);

		await addUsage(trx, guildId, UsageKind.Detection, transaction.usedBytes - startBytes);

		return result;
	});

	if (dropped) dependencies.noticesDropped?.(guildId);

	return outcome;
}

/**
 * Stores a value in a JSON column. Passing it as text keeps the driver from guessing a type, which
 * it does differently for arrays and objects.
 *
 * @param value The value.
 * @returns The expression to store.
 */
export function json(value: unknown): RawBuilder<unknown> {
	return sql`${JSON.stringify(value)}::text::jsonb`;
}
