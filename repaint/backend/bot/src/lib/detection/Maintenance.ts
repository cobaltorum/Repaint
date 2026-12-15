import { TIERS, TierLimitKey, retentionCutoffs, tierLimit } from "@repaint/config";
import {
	DB,
	DetectionActionStatus,
	DetectionCaseStatus,
	DetectionSubjectType,
	DetectionUndoStatus,
	MessageReportStatus,
	UsageKind
} from "@repaint/database";
import { ExpressionBuilder, sql } from "kysely";
import { CleanupOutcome, CleanupPlan, readUsage } from "@lib/Storage.js";
import { expireOverdueCases, refreshCase } from "@lib/detection/Cases.js";
import { GuildTransaction, runForGuild } from "@lib/detection/Transaction.js";
import { dropSkips, expireSkips } from "@lib/detection/Skips.js";
import { expireNames } from "@lib/detection/Profiles.js";
import { deleteTotals, utcDayOf } from "@lib/detection/Totals.js";
import { deleteModerationDays } from "@lib/ModerationTotals.js";
import { DetectionDependencies, DetectionGuildContext } from "@lib/detection/Types.js";

/**
 * How many rows one maintenance transaction changes, so it never holds a server's lock for long.
 */
const BATCH_SIZE = 200;

/**
 * How many closed cases one cleanup transaction removes.
 */
const CASE_BATCH_SIZE = 25;

/**
 * Cleanup keeps coverage gaps at least this long, so a case that opens soon still shows them.
 */
const MIN_GAP_AGE_MS = 86_400_000;

/**
 * One cleanup step: it removes a batch and returns how many items it removed.
 */
type CleanupStep = (transaction: GuildTransaction) => Promise<number>;

/**
 * What one maintenance pass did.
 */
export interface MaintenanceResult {
	/** Open cases whose scores were worked out again. */
	readonly refreshedCases: number;

	/** Open cases that passed the case age limit. */
	readonly expiredCases: number;

	/** Unused signals and coverage gaps past retention. */
	readonly deletedRecords: number;

	/** Signals whose content was removed. */
	readonly strippedSignals: number;
}

/**
 * Keeps one server's detection data within its time and storage limits.
 */
export class DetectionMaintenance {
	/**
	 * The database and clock.
	 */
	private readonly _dependencies: DetectionDependencies;

	/**
	 * @param dependencies The database and clock.
	 */
	public constructor(dependencies: DetectionDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Lists the servers with expired signals, overdue cases, data past retention, or interrupted
	 * actions. Each tier's shortest limits are used, so no server is missed; a pass on a server
	 * with nothing due changes nothing.
	 *
	 * @param interruptedBefore Also lists servers with actions claimed before this time.
	 * @returns The servers' IDs.
	 */
	public async findDueGuilds(interruptedBefore: Date): Promise<string[]> {
		const { database } = this._dependencies;

		const now = this._dependencies.now();
		const daysAgo = (days: number): Date => new Date(now.getTime() - days * 86_400_000);
		const shortest = (key: TierLimitKey): number =>
			Math.min(...TIERS.map(tier => tierLimit(key, tier.id)));

		const retention = retentionCutoffs(now, shortest("signal_retention_days"));
		const queries = await Promise.all([
			database
				.selectFrom("DetectionCase")
				.select("guild_id")
				.distinct()
				.where("status", "=", DetectionCaseStatus.Open)
				.where(eb =>
					eb.or([
						eb("next_expiry_at", "<=", now),
						eb("opened_at", "<=", daysAgo(shortest("case_age_days")))
					])
				)
				.execute(),
			database
				.selectFrom("DetectionSignal")
				.select("guild_id")
				.distinct()
				.where(eb =>
					eb.or([
						eb("created_at", "<", retention.records),
						eb.and([
							eb("content", "is not", null),
							eb("observed_at", "<", retention.content)
						])
					])
				)
				.execute(),
			database
				.selectFrom("DetectionGap")
				.select("guild_id")
				.distinct()
				.where("created_at", "<", retention.records)
				.execute(),
			database
				.selectFrom("DetectionSkip")
				.select("guild_id")
				.distinct()
				.where("created_at", "<", retention.records)
				.execute(),
			database
				.selectFrom("DetectionSkipDay")
				.select("guild_id")
				.distinct()
				.where("day", "<", retention.records.toISOString().slice(0, 10))
				.execute(),
			database
				.selectFrom("DetectionAction")
				.select("guild_id")
				.distinct()
				.where(eb =>
					eb.or([
						eb.and([
							eb("status", "=", DetectionActionStatus.Running),
							eb("started_at", "<", interruptedBefore)
						]),
						eb.and([
							eb("undo_status", "=", DetectionUndoStatus.Running),
							eb("undo_started_at", "<", interruptedBefore)
						])
					])
				)
				.execute()
		]);

		return [...new Set(queries.flat().map(row => row.guild_id))];
	}

	/**
	 * Applies a server's time limits: expired signals stop counting, overdue cases expire, and data
	 * past retention is removed.
	 *
	 * @param context The server's settings and limits.
	 * @returns What changed.
	 */
	public async run(context: DetectionGuildContext): Promise<MaintenanceResult> {
		const cases = await runForGuild(
			this._dependencies,
			context.guildId,
			async transaction => {
				const expiredCases = await expireOverdueCases(transaction, context);
				const due = await transaction.trx
					.selectFrom("DetectionCase")
					.selectAll()
					.where("guild_id", "=", context.guildId)
					.where("status", "=", DetectionCaseStatus.Open)
					.where("next_expiry_at", "<=", transaction.now)
					.limit(BATCH_SIZE)
					.execute();

				for (const row of due) await refreshCase(transaction, context, row);

				return { expiredCases, refreshedCases: due.length };
			}
		);
		const cutoffs = retentionCutoffs(
			this._dependencies.now(),
			context.limit("signal_retention_days")
		);

		const deletedSignals = await this._repeat(context.guildId, transaction =>
			deleteUnusedSignals(transaction, { createdBefore: cutoffs.records })
		);

		const deletedGaps = await this._repeat(context.guildId, transaction =>
			deleteGaps(transaction, cutoffs.records)
		);

		const strippedSignals = await this._repeat(context.guildId, transaction =>
			stripContent(transaction, { observedBefore: cutoffs.content, onlyCases: false })
		);

		const deletedSkips = await this._repeat(context.guildId, transaction =>
			expireSkips(transaction, cutoffs.records, BATCH_SIZE)
		);

		return {
			...cases,
			deletedRecords: deletedSignals + deletedGaps + deletedSkips,
			strippedSignals
		};
	}

	/**
	 * Lists the servers with name history or daily totals, which are swept once a day.
	 *
	 * @returns The servers' IDs.
	 */
	public async findDailyGuilds(): Promise<string[]> {
		const { database } = this._dependencies;
		const queries = await Promise.all(
			(
				[
					"DetectionName",
					"DetectionFlowDay",
					"DetectionKindDay",
					"ModerationDay"
				] as const
			).map(table => database.selectFrom(table).select("guild_id").distinct().execute())
		);

		return [...new Set(queries.flat().map(row => row.guild_id))];
	}

	/**
	 * Deletes a server's name history and daily totals past the days it keeps.
	 *
	 * @param context The server.
	 * @returns How many rows went.
	 */
	public async expireDaily(context: DetectionGuildContext): Promise<number> {
		const nameCutoff = new Date(
			this._dependencies.now().getTime() -
				context.config.account_content.history_days * 86_400_000
		);
		const deletedNames = await this._repeat(context.guildId, transaction =>
			expireNames(transaction, nameCutoff, BATCH_SIZE)
		);
		const kept = context.config.statistics_days;
		const deletedTotals = await runForGuild(
			this._dependencies,
			context.guildId,
			async transaction => {
				// Keeping none leaves nothing, today's included.
				const from = new Date(transaction.now.getTime() - (kept - 1) * 86_400_000);
				const gone = await deleteTotals(
					transaction.trx,
					context.guildId,
					utcDayOf(from)
				);

				transaction.usedBytes -= gone.bytes;

				return (
					gone.rows +
					(await deleteModerationDays(
						transaction.trx,
						context.guildId,
						utcDayOf(from)
					))
				);
			}
		);

		return deletedNames + deletedTotals;
	}

	/**
	 * Frees detection storage until usage reaches a target: first expired signals no case used,
	 * then old coverage gaps, then closed cases' content, then whole closed cases. Open cases are
	 * never touched.
	 *
	 * @param context The server.
	 * @param plan The target, and how old data must be.
	 * @returns What was removed.
	 */
	public async cleanup(
		context: DetectionGuildContext,
		plan: CleanupPlan
	): Promise<CleanupOutcome> {
		const startBytes = await readUsage(
			this._dependencies.database,
			context.guildId,
			UsageKind.Detection
		);
		const cutoffs = [plan.createdBefore === null ? null : new Date(plan.createdBefore)];

		// When old data isn't enough, the rule may go on to newer data.
		if (plan.createdBefore !== null && plan.shouldBypassOverflow) cutoffs.push(null);

		let bytes = startBytes;
		let deletedCount = 0;

		for (const cutoff of cutoffs) {
			const steps: CleanupStep[] = [
				transaction =>
					deleteUnusedSignals(transaction, {
						createdBefore: cutoff,
						expiredBy: transaction.now
					}),
				transaction => {
					const newest = new Date(transaction.now.getTime() - MIN_GAP_AGE_MS);

					return deleteGaps(
						transaction,
						cutoff && cutoff < newest ? cutoff : newest
					);
				},
				transaction => {
					const newest = new Date(transaction.now.getTime() - MIN_GAP_AGE_MS);

					return dropSkips(
						transaction,
						cutoff && cutoff < newest ? cutoff : newest,
						BATCH_SIZE
					);
				},
				transaction =>
					stripContent(transaction, { createdBefore: cutoff, onlyCases: true }),
				transaction => expireNames(transaction, cutoff ?? transaction.now, BATCH_SIZE),
				transaction => deleteClosedCases(transaction, cutoff)
			];

			for (const step of steps) {
				while (bytes > plan.targetBytes) {
					const result = await runForGuild(
						this._dependencies,
						context.guildId,
						async transaction => ({
							count: await step(transaction),
							usedBytes: transaction.usedBytes
						})
					);

					if (!result.count) break;

					deletedCount += result.count;
					bytes = result.usedBytes;
				}
			}
		}

		return {
			deletedCount,
			freedBytes: Math.max(0, startBytes - bytes),
			remainingBytes: bytes,
			isTargetReached: bytes <= plan.targetBytes
		};
	}

	/**
	 * Runs a batch until it has nothing left, in one transaction per batch.
	 *
	 * @param guildId The server.
	 * @param batch The batch, which returns how many rows it changed.
	 * @returns How many rows every batch changed.
	 */
	private async _repeat(
		guildId: string,
		batch: (transaction: GuildTransaction) => Promise<number>
	): Promise<number> {
		let total = 0;
		let count: number;

		do {
			count = await runForGuild(this._dependencies, guildId, batch);
			total += count;
		} while (count === BATCH_SIZE);

		return total;
	}
}

/**
 * Matches signals no case has attached.
 *
 * @param eb The expression builder.
 * @returns The condition.
 */
function isUnused(eb: ExpressionBuilder<DB, "DetectionSignal">) {
	return eb.not(
		eb.exists(
			eb
				.selectFrom("DetectionCaseSignal")
				.select("DetectionCaseSignal.signal_id")
				.whereRef("DetectionCaseSignal.guild_id", "=", "DetectionSignal.guild_id")
				.whereRef("DetectionCaseSignal.signal_id", "=", "DetectionSignal.id")
		)
	);
}

/**
 * Matches the signals that record a message's text as withheld while a member report of the
 * message waits. A report keeps its own copy of the text, which only these keep from being shown,
 * so they outlast every other limit until the report is reviewed.
 *
 * @param eb The expression builder.
 * @returns The condition.
 */
function holdsBackAReport(eb: ExpressionBuilder<DB, "DetectionSignal">) {
	return eb.and([
		eb("DetectionSignal.subject_type", "=", DetectionSubjectType.Message),
		sql<boolean>`jsonb_exists("DetectionSignal"."evidence", 'withheld')`,
		eb.exists(
			eb
				.selectFrom("MessageReport")
				.select("MessageReport.id")
				.whereRef("MessageReport.guild_id", "=", "DetectionSignal.guild_id")
				.where("MessageReport.status", "=", MessageReportStatus.Pending)
				.where(report =>
					report.or([
						report(
							"MessageReport.message_id",
							"=",
							report.ref("DetectionSignal.subject_id")
						),
						report(
							"MessageReport.reference_id",
							"=",
							report.ref("DetectionSignal.subject_id")
						)
					])
				)
		)
	]);
}

/**
 * Matches signals attached to an open case.
 *
 * @param eb The expression builder.
 * @returns The condition.
 */
function isInOpenCase(eb: ExpressionBuilder<DB, "DetectionSignal">) {
	return eb.exists(
		eb
			.selectFrom("DetectionCaseSignal")
			.innerJoin("DetectionCase", join =>
				join
					.onRef("DetectionCase.guild_id", "=", "DetectionCaseSignal.guild_id")
					.onRef("DetectionCase.id", "=", "DetectionCaseSignal.case_id")
			)
			.select("DetectionCaseSignal.signal_id")
			.whereRef("DetectionCaseSignal.guild_id", "=", "DetectionSignal.guild_id")
			.whereRef("DetectionCaseSignal.signal_id", "=", "DetectionSignal.id")
			.where("DetectionCase.status", "=", DetectionCaseStatus.Open)
	);
}

/**
 * Deletes a batch of signals no case used, oldest first.
 *
 * @param transaction The server's transaction.
 * @param options Only signals created before this time, when given, and only signals expired by
 * this time, when given.
 * @returns How many were deleted.
 */
async function deleteUnusedSignals(
	transaction: GuildTransaction,
	options: { readonly createdBefore: Date | null; readonly expiredBy?: Date }
): Promise<number> {
	const { createdBefore, expiredBy } = options;
	const rows = await transaction.trx
		.deleteFrom("DetectionSignal")
		.where("guild_id", "=", transaction.guildId)
		.where("id", "in", eb =>
			eb
				.selectFrom("DetectionSignal")
				.select("id")
				.where("guild_id", "=", transaction.guildId)
				.where(isUnused)
				.where(eb => eb.not(holdsBackAReport(eb)))
				.$if(createdBefore !== null, query =>
					query.where("created_at", "<", createdBefore!)
				)
				.$if(expiredBy !== undefined, query =>
					query.where("expires_at", "<=", expiredBy!)
				)
				.orderBy("created_at")
				.limit(BATCH_SIZE)
		)
		.returning("size")
		.execute();

	transaction.usedBytes -= sum(rows.map(row => row.size));

	return rows.length;
}

/**
 * Deletes a batch of coverage gaps created before a time. Cases keep them in their history.
 *
 * @param transaction The server's transaction.
 * @param createdBefore The retention cutoff.
 * @returns How many were deleted.
 */
async function deleteGaps(transaction: GuildTransaction, createdBefore: Date): Promise<number> {
	const rows = await transaction.trx
		.deleteFrom("DetectionGap")
		.where("guild_id", "=", transaction.guildId)
		.where("id", "in", eb =>
			eb
				.selectFrom("DetectionGap")
				.select("id")
				.where("guild_id", "=", transaction.guildId)
				.where("created_at", "<", createdBefore)
				.orderBy("created_at")
				.limit(BATCH_SIZE)
		)
		.returning("size")
		.execute();

	transaction.usedBytes -= sum(rows.map(row => row.size));

	return rows.length;
}

/**
 * Removes the content of a batch of signals that no open case holds, oldest first. The files a
 * cleared image screen covered go with it, so an alert stops linking them.
 *
 * @param transaction The server's transaction.
 * @param options Only signals observed or created before these times, when given, and with
 * `onlyCases`, only signals a closed case holds.
 * @returns How many signals lost their content.
 */
async function stripContent(
	transaction: GuildTransaction,
	options: {
		readonly observedBefore?: Date;
		readonly createdBefore?: Date | null;
		readonly onlyCases: boolean;
	}
): Promise<number> {
	const { observedBefore, createdBefore, onlyCases } = options;
	const rows = await transaction.trx
		.selectFrom("DetectionSignal")
		.select(["id", "content_size"])
		.where("guild_id", "=", transaction.guildId)
		.where(eb =>
			eb.or([
				eb("content", "is not", null),
				sql<boolean>`jsonb_exists("evidence", 'media')`
			])
		)
		.where(eb => eb.not(isInOpenCase(eb)))
		.$if(onlyCases, query => query.where(eb => eb.not(isUnused(eb))))
		.$if(observedBefore !== undefined, query =>
			query.where("observed_at", "<", observedBefore!)
		)
		.$if(Boolean(createdBefore), query => query.where("created_at", "<", createdBefore!))
		.orderBy("created_at")
		.limit(BATCH_SIZE)
		.execute();

	if (!rows.length) return 0;

	await transaction.trx
		.updateTable("DetectionSignal")
		.set({
			content: null,
			evidence: sql`"evidence" - 'media'`,
			content_removed_at: transaction.now,
			size: sql<number>`"size" - "content_size"`,
			content_size: 0
		})
		.where("guild_id", "=", transaction.guildId)
		.where(
			"id",
			"in",
			rows.map(row => row.id)
		)
		.execute();

	transaction.usedBytes -= sum(rows.map(row => row.content_size));

	return rows.length;
}

/**
 * Deletes a batch of closed cases, oldest first, with their history, actions, and the expired
 * signals only they used. A case with an action or undo still waiting to run is kept.
 *
 * @remarks A live signal outlives its deleted case, so another flow can still use it. Its record of
 * the flows that used it keeps it from counting for them again.
 * @param transaction The server's transaction.
 * @param closedBefore Only cases closed before this time, or null for any.
 * @returns How many cases were deleted.
 */
async function deleteClosedCases(
	transaction: GuildTransaction,
	closedBefore: Date | null
): Promise<number> {
	const { trx, guildId, now } = transaction;
	const cases = await trx
		.selectFrom("DetectionCase")
		.select(["id", "size"])
		.where("guild_id", "=", guildId)
		.where("status", "!=", DetectionCaseStatus.Open)
		.$if(closedBefore !== null, query => query.where("closed_at", "<", closedBefore!))
		.where(eb =>
			eb.not(
				eb.exists(
					eb
						.selectFrom("DetectionAction")
						.select("DetectionAction.id")
						.whereRef("DetectionAction.guild_id", "=", "DetectionCase.guild_id")
						.whereRef("DetectionAction.case_id", "=", "DetectionCase.id")
						.where(action =>
							action.or([
								action("DetectionAction.status", "in", [
									DetectionActionStatus.Pending,
									DetectionActionStatus.Running
								]),
								action("DetectionAction.undo_status", "in", [
									DetectionUndoStatus.Pending,
									DetectionUndoStatus.Running
								])
							])
						)
				)
			)
		)
		.orderBy("closed_at")
		.limit(CASE_BATCH_SIZE)
		.execute();

	if (!cases.length) return 0;

	const caseIds = cases.map(row => row.id);
	const events = await trx
		.deleteFrom("DetectionCaseEvent")
		.where("guild_id", "=", guildId)
		.where("case_id", "in", caseIds)
		.returning("size")
		.execute();
	const actions = await trx
		.deleteFrom("DetectionAction")
		.where("guild_id", "=", guildId)
		.where("case_id", "in", caseIds)
		.returning("size")
		.execute();
	const links = await trx
		.deleteFrom("DetectionCaseSignal")
		.where("guild_id", "=", guildId)
		.where("case_id", "in", caseIds)
		.returning("signal_id")
		.execute();

	await trx
		.deleteFrom("DetectionCase")
		.where("guild_id", "=", guildId)
		.where("id", "in", caseIds)
		.execute();

	const signals = links.length
		? await trx
				.deleteFrom("DetectionSignal")
				.where("guild_id", "=", guildId)
				.where(
					"id",
					"in",
					links.map(link => link.signal_id)
				)
				.where("expires_at", "<=", now)
				.where(isUnused)
				.where(eb => eb.not(holdsBackAReport(eb)))
				.returning("size")
				.execute()
		: [];

	transaction.usedBytes -= sum(
		[...cases, ...events, ...actions, ...signals].map(row => row.size)
	);

	return cases.length;
}

/**
 * Adds up sizes.
 *
 * @param sizes The sizes.
 * @returns Their total.
 */
function sum(sizes: readonly number[]): number {
	return sizes.reduce((total, size) => total + size, 0);
}
