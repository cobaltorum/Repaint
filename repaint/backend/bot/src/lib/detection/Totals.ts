import {
	DB,
	DetectionActorType,
	DetectionCase,
	DetectionCaseStatus,
	DetectionCloseReason
} from "@repaint/database";
import { Transaction, sql } from "kysely";

/**
 * The bytes a flow's day takes in detection storage.
 */
export const FLOW_DAY_BYTES = 192;

/**
 * The bytes a kind's day takes in detection storage.
 */
export const KIND_DAY_BYTES = 128;

/**
 * How a case ended, as the totals count it.
 */
export type Outcome = "closed_by_itself" | "confirmed" | "false_positive" | "expired" | "moved";

/**
 * How soon a moderator decided on a waiting case, each band below its time.
 */
const REVIEW_BANDS = [
	["reviewed_15m", 15 * 60_000],
	["reviewed_1h", 3_600_000],
	["reviewed_6h", 6 * 3_600_000],
	["reviewed_1d", 86_400_000],
	["reviewed_3d", 3 * 86_400_000],
	["reviewed_later", Number.POSITIVE_INFINITY]
] as const;

/**
 * How soon a moderator decided.
 */
export type ReviewBand = (typeof REVIEW_BANDS)[number][0];

/**
 * The columns of the review bands, the soonest first.
 */
export const REVIEW_BAND_COLUMNS: readonly ReviewBand[] = REVIEW_BANDS.map(([column]) => column);

/**
 * The counted columns of a flow's day.
 */
const FLOW_COLUMNS = [
	"opened",
	"closed_by_itself",
	"confirmed",
	"false_positive",
	"expired",
	"moved",
	...REVIEW_BAND_COLUMNS
] as const;

/**
 * A counted column of a flow's day.
 */
type FlowColumn = (typeof FLOW_COLUMNS)[number];

/**
 * Counts to add to a flow's day.
 */
type FlowCounts = Partial<Record<FlowColumn, number>>;

/**
 * Counts to add to a flow's day.
 */
interface FlowChange {
	/** The flow. */
	readonly flowId: string;

	/** Its name now. */
	readonly flowName: string;

	/** The UTC day. */
	readonly day: string;

	/** The counts. */
	readonly counts: FlowCounts;
}

/**
 * The kinds of a case a moderator decided on.
 */
interface KindChange {
	/** The UTC day. */
	readonly day: string;

	/** The case's signal kinds. */
	readonly kinds: readonly string[];

	/** The verdict. */
	readonly outcome: "confirmed" | "false_positive";
}

/**
 * A closed case counted again under another outcome.
 */
interface Move {
	/** The flow. */
	readonly flowId: string;

	/** The UTC day it was closed. */
	readonly day: string;

	/** How it was counted. */
	readonly from: Outcome;

	/** How it's counted now. */
	readonly to: Outcome;

	/** Its signal kinds, for a verdict. */
	readonly kinds: readonly string[];
}

/**
 * Gets a time's UTC day.
 *
 * @param at The time.
 * @returns The day, such as "2026-11-29".
 */
export function utcDayOf(at: Date): string {
	return at.toISOString().slice(0, 10);
}

/**
 * Finds how soon a verdict came.
 *
 * @param ms How long after opening, in milliseconds.
 * @returns The band.
 */
export function reviewBand(ms: number): ReviewBand {
	return REVIEW_BANDS.find(([, below]) => ms < below)?.[0] ?? "reviewed_later";
}

/**
 * Tells how a case ended.
 *
 * @param status Its status.
 * @param reason Why it closed.
 * @param closedBy Who closed it.
 * @returns The outcome.
 */
export function outcomeOf(
	status: DetectionCaseStatus,
	reason: DetectionCloseReason | null,
	closedBy: DetectionActorType | null
): Outcome {
	const isByModerator = closedBy === DetectionActorType.Moderator;

	if (status === DetectionCaseStatus.Confirmed)
		return isByModerator ? "confirmed" : "closed_by_itself";
	if (status === DetectionCaseStatus.Dismissed)
		return isByModerator ? "false_positive" : "closed_by_itself";
	if (reason === DetectionCloseReason.Routed) return "moved";

	return status === DetectionCaseStatus.Expired || reason === DetectionCloseReason.OverflowClosed
		? "expired"
		: "closed_by_itself";
}

/**
 * Checks whether an outcome is a moderator's verdict.
 *
 * @param outcome The outcome.
 * @returns Whether it is.
 */
export function isVerdict(outcome: Outcome): outcome is "confirmed" | "false_positive" {
	return outcome === "confirmed" || outcome === "false_positive";
}

/**
 * A transaction's changes to the daily totals of each flow's cases and the kinds moderators
 * decided on, written as the transaction ends.
 */
export default class CaseTotals {
	/**
	 * Counts to add, by flow and day.
	 */
	private readonly _flows = new Map<string, FlowChange>();

	/**
	 * Verdicts' kinds to count.
	 */
	private readonly _kinds: KindChange[] = [];

	/**
	 * Closed cases counted again.
	 */
	private readonly _moves: Move[] = [];

	/**
	 * Whether there's nothing to write.
	 */
	public get isEmpty(): boolean {
		return !this._flows.size && !this._moves.length && !this._kinds.length;
	}

	/**
	 * Counts a case opened.
	 *
	 * @param row The case.
	 */
	public opened(row: DetectionCase): void {
		this._add(row, utcDayOf(row.opened_at), { opened: 1 });
	}

	/**
	 * Counts a case closed, or a closed case's outcome changed. A case moved to another flow is
	 * counted there, whatever is said of it later.
	 *
	 * @param before The case before.
	 * @param after The case after.
	 * @param kinds Its signal kinds, for a verdict.
	 */
	public closed(before: DetectionCase, after: DetectionCase, kinds: readonly string[]): void {
		const to = outcomeOf(after.status, after.close_reason, after.closed_by_type);

		if (before.status !== DetectionCaseStatus.Open) {
			if (!before.closed_at) return;

			const from = outcomeOf(before.status, before.close_reason, before.closed_by_type);

			if (from !== to && from !== "moved")
				this._moves.push({
					flowId: after.flow_id,
					day: utcDayOf(before.closed_at),
					from,
					to,
					kinds
				});

			return;
		}

		const closedAt = after.closed_at ?? after.updated_at;
		const day = utcDayOf(closedAt);

		this._add(after, day, {
			[to]: 1,
			...(isVerdict(to) && {
				[reviewBand(closedAt.getTime() - after.opened_at.getTime())]: 1
			})
		});

		if (isVerdict(to) && kinds.length) this._kinds.push({ day, kinds, outcome: to });
	}

	/**
	 * Writes the changes.
	 *
	 * @param trx The transaction.
	 * @param guildId The server.
	 * @returns The bytes new rows take.
	 */
	public async write(trx: Transaction<DB>, guildId: string): Promise<number> {
		let bytes = 0;

		for (const change of this._flows.values()) bytes += await writeFlow(trx, guildId, change);

		const kinds = [...this._kinds];

		for (const move of this._moves)
			if ((await moveCount(trx, guildId, move)) && isVerdict(move.to) && move.kinds.length)
				kinds.push({ day: move.day, kinds: move.kinds, outcome: move.to });

		return bytes + (await writeKinds(trx, guildId, kinds));
	}

	/**
	 * Adds counts to a flow's day.
	 *
	 * @param row The case.
	 * @param day The UTC day.
	 * @param counts The counts.
	 */
	private _add(row: DetectionCase, day: string, counts: FlowCounts): void {
		const key = `${row.flow_id}\n${day}`;
		const known: FlowCounts = { ...this._flows.get(key)?.counts };

		for (const column of FLOW_COLUMNS) {
			const count = counts[column];

			if (count) known[column] = (known[column] ?? 0) + count;
		}

		this._flows.set(key, {
			flowId: row.flow_id,
			flowName: row.flow_name,
			day,
			counts: known
		});
	}
}

/**
 * Moves a closed case's count from one outcome to another. A day no longer kept, or from before
 * totals were, has nothing to move.
 *
 * @param trx The transaction.
 * @param guildId The server.
 * @param move The move.
 * @returns Whether it was moved.
 */
async function moveCount(trx: Transaction<DB>, guildId: string, move: Move): Promise<boolean> {
	const moved = await trx
		.updateTable("DetectionFlowDay")
		.set(eb => ({
			[move.from]: eb(move.from, "-", 1),
			[move.to]: eb(move.to, "+", 1)
		}))
		.where("guild_id", "=", guildId)
		.where("flow_id", "=", move.flowId)
		.where("day", "=", move.day)
		.where(move.from, ">", 0)
		.returning("flow_id")
		.execute();

	return moved.length > 0;
}

/**
 * Adds counts to a flow's day.
 *
 * @param trx The transaction.
 * @param guildId The server.
 * @param change The counts.
 * @returns The bytes a new row takes, or 0.
 */
async function writeFlow(
	trx: Transaction<DB>,
	guildId: string,
	change: FlowChange
): Promise<number> {
	const count = (column: FlowColumn): number => change.counts[column] ?? 0;
	const [row] = await trx
		.insertInto("DetectionFlowDay")
		.values({
			guild_id: guildId,
			flow_id: change.flowId,
			day: change.day,
			flow_name: change.flowName,
			opened: count("opened"),
			closed_by_itself: count("closed_by_itself"),
			confirmed: count("confirmed"),
			false_positive: count("false_positive"),
			expired: count("expired"),
			moved: count("moved"),
			reviewed_15m: count("reviewed_15m"),
			reviewed_1h: count("reviewed_1h"),
			reviewed_6h: count("reviewed_6h"),
			reviewed_1d: count("reviewed_1d"),
			reviewed_3d: count("reviewed_3d"),
			reviewed_later: count("reviewed_later"),
			size: FLOW_DAY_BYTES
		})
		.onConflict(conflict =>
			conflict.columns(["guild_id", "flow_id", "day"]).doUpdateSet(eb => ({
				flow_name: change.flowName,
				...Object.fromEntries(
					FLOW_COLUMNS.filter(column => count(column)).map(column => [
						column,
						eb(`DetectionFlowDay.${column}`, "+", count(column))
					])
				)
			}))
		)
		// Only a row just made has no transaction of its own before this one.
		.returning(sql<boolean>`xmax = 0`.as("is_new"))
		.execute();

	return row?.is_new ? FLOW_DAY_BYTES : 0;
}

/**
 * Counts verdicts' kinds by day.
 *
 * @param trx The transaction.
 * @param guildId The server.
 * @param changes The verdicts' kinds.
 * @returns The bytes new rows take.
 */
async function writeKinds(
	trx: Transaction<DB>,
	guildId: string,
	changes: readonly KindChange[]
): Promise<number> {
	const counts = new Map<
		string,
		{ kind: string; day: string; confirmed: number; false_positive: number }
	>();

	for (const { day, kinds, outcome } of changes)
		for (const kind of kinds) {
			const key = `${kind}\n${day}`;
			const row = counts.get(key) ?? { kind, day, confirmed: 0, false_positive: 0 };

			row[outcome] += 1;
			counts.set(key, row);
		}

	if (!counts.size) return 0;

	const rows = await trx
		.insertInto("DetectionKindDay")
		.values(
			[...counts.values()].map(row => ({
				guild_id: guildId,
				...row,
				size: KIND_DAY_BYTES
			}))
		)
		.onConflict(conflict =>
			conflict.columns(["guild_id", "kind", "day"]).doUpdateSet(eb => ({
				confirmed: eb("DetectionKindDay.confirmed", "+", eb.ref("excluded.confirmed")),
				false_positive: eb(
					"DetectionKindDay.false_positive",
					"+",
					eb.ref("excluded.false_positive")
				)
			}))
		)
		.returning(sql<boolean>`xmax = 0`.as("is_new"))
		.execute();

	return rows.filter(row => row.is_new).length * KIND_DAY_BYTES;
}

/**
 * Deletes a server's totals before a day.
 *
 * @param trx The transaction.
 * @param guildId The server.
 * @param keptFrom The first day kept.
 * @returns How many rows went, and the bytes they took.
 */
export async function deleteTotals(
	trx: Transaction<DB>,
	guildId: string,
	keptFrom: string
): Promise<{ rows: number; bytes: number }> {
	const flows = await trx
		.deleteFrom("DetectionFlowDay")
		.where("guild_id", "=", guildId)
		.where("day", "<", keptFrom)
		.returning("size")
		.execute();
	const kinds = await trx
		.deleteFrom("DetectionKindDay")
		.where("guild_id", "=", guildId)
		.where("day", "<", keptFrom)
		.returning("size")
		.execute();
	const gone = [...flows, ...kinds];

	return { rows: gone.length, bytes: gone.reduce((total, row) => total + row.size, 0) };
}
