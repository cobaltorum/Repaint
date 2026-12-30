import {
	CaseSubject,
	Coverage,
	CoverageGapSchema,
	DetectionFlow,
	GapInput,
	ReviewVerdict,
	SignalInput,
	SignalProducer,
	MAX_ROUTE_HOPS,
	ValidSignal,
	admitSignal,
	caseSubjectFor,
	coverageOf,
	flowListensTo,
	isReversible,
	isWithheldEvidence,
	isReviewable,
	producerName,
	resolveSignalKind,
	serverSignalKinds,
	validateGap,
	validateSignal,
	verdictStatus
} from "@repaint/config";
import {
	DetectionAction,
	DetectionActionStatus,
	DetectionActionType,
	DetectionActorType,
	DetectionCase,
	DetectionCaseEvent,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionGapReason,
	DetectionSignal,
	DetectionUndoStatus,
	SignalSource,
	UsageKind,
	nextId
} from "@repaint/database";
import { readUsage } from "@lib/Storage.js";
import {
	FlowSubject,
	MoveRefusal,
	ReportedGap,
	activeFlows,
	evaluateCase,
	flagCase,
	moveCase,
	queueVerdictActions,
	recordGapsOnOpenCases,
	subjectKey
} from "@lib/detection/CaseEvaluation.js";
import {
	cancelActions,
	closeCase,
	expireOverdueCases,
	refreshCase,
	Confirmation,
	confirmBlocker,
	readCaseCover
} from "@lib/detection/Cases.js";
import { GuildTransaction, json, runForGuild } from "@lib/detection/Transaction.js";
import {
	GAP_BYTES,
	signalBytes,
	CaseResult,
	DetectionDependencies,
	DetectionGuildContext,
	SignalResult,
	SubmissionResult
} from "@lib/detection/Types.js";
import { SkippedMessage, recordSkips, unlistSkips } from "@lib/detection/Skips.js";

/**
 * Why a confirmed case's punishments were dropped: its alert couldn't show everything.
 */
const WITHHELD_CONTENT_CODE = "withheld_content";

/**
 * Why confirming dropped a proposal the moderator wasn't shown all of the case for.
 */
const NOT_ALL_SHOWN_CODE = "not_all_shown";

/**
 * The input named by the gap that marks a signal stored without its content.
 */
const CONTENT_INPUT = "evidence_content";

/**
 * What a producer saw in one check: its signals, and what it couldn't check.
 */
export interface Observation {
	/** The signals. */
	readonly signals?: readonly SignalInput[];

	/** Checks that couldn't run, including ones that produced no signal. */
	readonly gaps?: readonly GapInput[];
}

/**
 * What reviewing a case did.
 */
export type ReviewResult =
	| { readonly status: "reviewed" | "already_closed"; readonly case: DetectionCase }
	| { readonly status: "not_found" | "changed" };

/**
 * A signal attached to a case, as a case view shows it.
 */
export type CaseSignal = Omit<DetectionSignal, "content"> & {
	/** Its content, only when asked for. */
	readonly content: unknown;

	/** Whether it has content, shown or not. */
	readonly hasContent: boolean;

	/** The weight it attached with. */
	readonly weight: number;
};

/**
 * Everything one case view needs.
 */
export interface CaseDetail {
	/** The case. */
	readonly case: DetectionCase;

	/** The attached signals. Their content is only included when asked for. */
	readonly signals: readonly CaseSignal[];

	/** The case's history, oldest first. */
	readonly events: readonly DetectionCaseEvent[];

	/** The case's actions, in the order they were decided. */
	readonly actions: readonly DetectionAction[];

	/** What wasn't checked about the case's subject. */
	readonly coverage: Coverage;
}

/**
 * How full a server's queue is.
 */
export interface QueueSummary {
	/** How many cases are open. */
	readonly openCount: number;

	/** The tier's open case limit. */
	readonly limit: number;

	/** Whether the queue is full. */
	readonly isFull: boolean;
}

/**
 * Whether anything was refused or stored without content during one submission, because storage
 * is full.
 */
interface StorageState {
	isFull: boolean;
}

/**
 * What moving a case by hand did.
 */
export type HandMoveResult =
	| {
			readonly status: "moved";
			/** The case it became. */
			readonly caseId: number;
			/** The member it's about, if any. */
			readonly memberId: string | null;
			/** The cases to bring up to date, the one it left first. */
			readonly cases: readonly CaseResult[];
	  }
	| { readonly status: "refused"; readonly why: MoveRefusal }
	| { readonly status: "not_found" | "already_closed" };

/**
 * What a moderator's flag did.
 */
export type FlagResult =
	| {
			readonly status: "flagged";
			/** The case it opened or joined. */
			readonly caseId: number;
			/** The cases to bring up to date. */
			readonly cases: readonly CaseResult[];
	  }
	/** The module is off, the flow isn't running, or it was refused. */
	| { readonly status: "off" | "no_flow" | FlagRefusal };

/**
 * Why a flag was refused.
 */
type FlagRefusal = "queue_full" | "storage_full" | "rejected";

/**
 * Undoes the transaction of a flag that can't be taken.
 */
class FlagRefused extends Error {
	/**
	 * Why it was refused.
	 */
	public readonly reason: FlagRefusal;

	/**
	 * @param reason Why it was refused.
	 */
	public constructor(reason: FlagRefusal) {
		super(`The flag was refused: ${reason}.`);
		this.reason = reason;
	}
}

/**
 * Stores signals and coverage gaps, turns them into cases as each server's flows decide, and
 * applies reviews.
 */
export default class DetectionStore {
	/**
	 * The database, clock, and signal kinds.
	 */
	private readonly _dependencies: DetectionDependencies;

	/**
	 * @param dependencies The database, clock, and signal kinds.
	 */
	public constructor(dependencies: DetectionDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Stores what a producer observed in one server and evaluates the server's flows, all in one
	 * transaction.
	 *
	 * @remarks While the server has detection turned off, nothing is stored or evaluated.
	 * @param context The server's settings and limits.
	 * @param producer Who observed it.
	 * @param observation The signals and gaps.
	 * @returns How each signal was handled, and what happened to cases.
	 */
	public async submit(
		context: DetectionGuildContext,
		producer: SignalProducer,
		observation: Observation
	): Promise<SubmissionResult> {
		if (!context.config.enabled)
			return {
				signals: (observation.signals ?? []).map(() => ({ status: "disabled" })),
				rejectedGaps: 0,
				cases: [],
				refusedFlows: [],
				fullQueueFlows: [],
				unroutedFlows: [],
				isStorageFull: false,
				usedBytes: await this.usage(context.guildId)
			};

		return runForGuild(this._dependencies, context.guildId, async transaction => {
			// A case past its age no longer takes a place in the queue or new signals.
			await expireOverdueCases(transaction, context);

			const storage: StorageState = { isFull: false };
			const stored = await this._storeSignals(
				transaction,
				context,
				producer,
				observation.signals ?? [],
				storage
			);
			const reported = await this._storeGaps(
				transaction,
				context,
				producer,
				observation.gaps ?? [],
				storage
			);

			await recordGapsOnOpenCases(transaction, context, [
				...stored.gaps,
				...reported.gaps
			]);

			const { cases, refusedFlows, fullQueueFlows, unroutedFlows } =
				await this._evaluatePasses(
					transaction,
					context,
					activeFlows(context).flatMap(flow =>
						caseSubjects(context, flow, stored.signals).map(subject => ({
							flow,
							subject
						}))
					)
				);

			return {
				signals: stored.results,
				rejectedGaps: reported.rejected,
				cases,
				refusedFlows,
				fullQueueFlows,
				unroutedFlows,
				isStorageFull: storage.isFull,
				usedBytes: transaction.usedBytes
			};
		});
	}

	/**
	 * Stores a moderator's flag and opens or joins a case about it in the flow they chose. Only
	 * that flow reads it, and the case waits for review whatever the flow's levels say. A refused
	 * flag leaves nothing behind.
	 *
	 * @remarks The caller checks that the member may flag this in the server.
	 * @param context The server's settings and limits.
	 * @param data The flow, and the flag as a signal.
	 * @returns What happened.
	 */
	public async flag(
		context: DetectionGuildContext,
		data: { readonly flowId: string; readonly signal: SignalInput }
	): Promise<FlagResult> {
		if (!context.config.enabled) return { status: "off" };

		try {
			return await runForGuild(this._dependencies, context.guildId, async transaction => {
				await expireOverdueCases(transaction, context);

				const flow = activeFlows(context).find(found => found.id === data.flowId);

				if (!flow) return { status: "no_flow" };

				const stored = await this._storeSignals(
					transaction,
					context,
					{ source: SignalSource.Report },
					[data.signal],
					{ isFull: false }
				);
				const [result] = stored.results;
				const [valid] = stored.signals;

				if (!result || !("signalId" in result) || !valid)
					throw new FlagRefused(
						result?.status === "refused" ? "storage_full" : "rejected"
					);

				// Only the flow the moderator chose is given it.
				await transaction.trx
					.updateTable("DetectionSignal")
					.set({ routed_to: [flow.id] })
					.where("guild_id", "=", context.guildId)
					.where("id", "=", result.signalId)
					.execute();

				const pass = await flagCase(transaction, context, {
					flow,
					subject: caseSubjectFor(flow, valid),
					signalId: result.signalId
				});

				if (pass.outcome !== "changed")
					throw new FlagRefused(
						pass.outcome === "refused" ? "queue_full" : "rejected"
					);

				// Anything its arrival or a level passed on is evaluated where it went.
				const later = await this._evaluatePasses(transaction, context, [
					...pass.followUps
				]);
				const cases = new Map(
					[...pass.cases, ...later.cases].map(entry => [entry.caseId, entry])
				);
				const open = pass.cases.findLast(
					entry => entry.status === DetectionCaseStatus.Open
				);
				const caseId = (open ?? pass.cases[0])?.caseId;

				if (!caseId) throw new FlagRefused("rejected");

				return { status: "flagged", caseId, cases: [...cases.values()] };
			});
		} catch (error) {
			if (error instanceof FlagRefused) return { status: error.reason };

			throw error;
		}
	}

	/**
	 * Stops a signal counting, such as that of a report a moderator disregarded, and works out
	 * again the open cases it counted in. Nothing already done is undone.
	 *
	 * @param context The server's settings and limits.
	 * @param data Who sent it, and its retry key.
	 * @returns The cases it was in.
	 */
	public withdraw(
		context: DetectionGuildContext,
		data: { readonly producer: string; readonly idempotencyKey: string }
	): Promise<number[]> {
		return runForGuild(this._dependencies, context.guildId, async transaction => {
			const found = await transaction.trx
				.updateTable("DetectionSignal")
				.set({ expires_at: transaction.now })
				.where("guild_id", "=", context.guildId)
				.where("producer", "=", data.producer)
				.where("idempotency_key", "=", data.idempotencyKey)
				.where("expires_at", ">", transaction.now)
				.returning("id")
				.executeTakeFirst();

			if (!found) return [];

			const cases = await transaction.trx
				.selectFrom("DetectionCaseSignal as link")
				.innerJoin("DetectionCase as case", join =>
					join
						.onRef("case.guild_id", "=", "link.guild_id")
						.onRef("case.id", "=", "link.case_id")
				)
				.selectAll("case")
				.where("link.guild_id", "=", context.guildId)
				.where("link.signal_id", "=", found.id)
				.where("case.status", "=", DetectionCaseStatus.Open)
				.execute();

			for (const row of cases) await refreshCase(transaction, context, row);

			return cases.map(row => row.id);
		});
	}

	/**
	 * Moves an open case to another flow for a moderator. The case it becomes waits for review.
	 *
	 * @remarks The caller checks that the member may review cases in this server.
	 * @param context The server whose case it is.
	 * @param data The case, the flow, and the moderator.
	 * @returns What happened, with the cases to bring up to date.
	 */
	public moveCase(
		context: DetectionGuildContext,
		data: { readonly caseId: number; readonly flowId: string; readonly moderatorId: string }
	): Promise<HandMoveResult> {
		return runForGuild(this._dependencies, context.guildId, async transaction => {
			const row = await transaction.trx
				.selectFrom("DetectionCase")
				.selectAll()
				.where("guild_id", "=", context.guildId)
				.where("id", "=", data.caseId)
				.executeTakeFirst();

			if (!row) return { status: "not_found" };
			if (row.status !== DetectionCaseStatus.Open) return { status: "already_closed" };

			const target = activeFlows(context).find(flow => flow.id === data.flowId);

			if (!target || target.id === row.flow_id) return { status: "refused", why: "off" };

			const moved = await moveCase(transaction, context, {
				row,
				target,
				actor: { type: DetectionActorType.Moderator, id: data.moderatorId },
				isByHand: true
			});

			if (moved.status === "refused") return moved;

			const arrived = moved.pass.cases[0];

			return arrived
				? {
						status: "moved",
						caseId: arrived.caseId,
						memberId: row.member_id,
						cases: [{ ...arrived, caseId: row.id }, ...moved.pass.cases]
					}
				: { status: "refused", why: "not_taken" };
		});
	}

	/**
	 * Applies a moderator's verdict. Confirming runs the proposed actions on every signal the case
	 * counted. Dismissing drops every action that hasn't started and queues an undo for each
	 * completed one that can be undone.
	 *
	 * @remarks Reviews never need storage room, so a full server can still review.
	 * @param context The server whose case it is. A case of another server isn't found.
	 * @param data The case, the verdict, the moderator, and, where what they were shown is known,
	 * how confirming is applied.
	 * @returns What happened, or `changed` when something they weren't shown joined the case.
	 */
	public review(
		context: DetectionGuildContext,
		data: {
			readonly caseId: number;
			readonly verdict: ReviewVerdict;
			readonly moderatorId: string;
			readonly confirmation?: Confirmation;
		}
	): Promise<ReviewResult> {
		return runForGuild(this._dependencies, context.guildId, async transaction => {
			const row = await transaction.trx
				.selectFrom("DetectionCase")
				.selectAll()
				.where("guild_id", "=", context.guildId)
				.where("id", "=", data.caseId)
				.executeTakeFirst();

			if (!row) return { status: "not_found" };
			if (!isReviewable(row.status)) return { status: "already_closed", case: row };

			const confirmation = data.verdict === "confirm" ? data.confirmation : undefined;
			const isDeletionsOnly = confirmation?.kind === "deletions_only";

			// Held against the case as it is now: something unseen may have joined since.
			if (confirmation) {
				const cover = await readCaseCover(transaction.trx, context.guildId, row.id);
				const blocker = confirmBlocker(
					cover,
					confirmation.kind === "full" ? confirmation.shown : new Set()
				);

				if (blocker === "media" || (blocker && !isDeletionsOnly))
					return { status: "changed" };
			}

			const outcome =
				data.verdict === "confirm"
					? await this._confirmActions(
							transaction,
							row.id,
							data.moderatorId,
							isDeletionsOnly
						)
					: await this._dismissActions(transaction, row.id, data.moderatorId);
			const closed = await closeCase(transaction, row, {
				status: verdictStatus(data.verdict),
				reason: DetectionCloseReason.Reviewed,
				actor: { type: DetectionActorType.Moderator, id: data.moderatorId },
				data: outcome
			});

			await queueVerdictActions(
				transaction,
				context,
				closed,
				data.verdict === "confirm" ? "confirmed" : "false_positive"
			);

			return { status: "reviewed", case: closed };
		});
	}

	/**
	 * Evaluates flows about case subjects, and then the flows they passed signals on to. Routes
	 * can't run in a circle, so the passes end.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's settings and limits.
	 * @param first The flows and subjects to start with.
	 * @returns The cases that changed, and the flows that turned cases away, had full queues, or
	 * routed nowhere.
	 */
	private async _evaluatePasses(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		first: readonly FlowSubject[]
	): Promise<{
		cases: CaseResult[];
		refusedFlows: DetectionFlow[];
		fullQueueFlows: DetectionFlow[];
		unroutedFlows: DetectionFlow[];
	}> {
		const cases = new Map<number, CaseResult>();
		const refusedFlows = new Set<DetectionFlow>();
		const fullQueueFlows = new Set<DetectionFlow>();
		const unroutedFlows = new Set<DetectionFlow>();
		let work = [...first];

		for (let pass = 0; work.length && pass <= MAX_ROUTE_HOPS; pass++) {
			const next = new Map<string, FlowSubject>();

			for (const { flow, subject } of work) {
				const done = await evaluateCase(transaction, context, flow, subject);

				if (done.outcome === "refused") {
					refusedFlows.add(flow);
					fullQueueFlows.add(flow);
				}

				for (const result of done.cases) {
					const before = cases.get(result.caseId);

					cases.set(result.caseId, {
						...result,
						isNew: result.isNew || before?.isNew === true,
						escalates: result.escalates || before?.escalates === true,
						alertsBand: result.alertsBand ?? before?.alertsBand ?? null
					});
				}

				for (const full of done.fullQueue) fullQueueFlows.add(full);
				for (const unrouted of done.unrouted) unroutedFlows.add(unrouted);
				for (const follow of done.followUps)
					next.set(`${follow.flow.id}:${subjectKey(follow.subject)}`, follow);
			}

			work = [...next.values()];
		}

		return {
			cases: [...cases.values()],
			refusedFlows: [...refusedFlows],
			fullQueueFlows: [...fullQueueFlows],
			unroutedFlows: [...unroutedFlows]
		};
	}

	/**
	 * Reads a case with its signals, history, actions, and what wasn't checked.
	 *
	 * @param guildId The server whose case it is.
	 * @param caseId The case.
	 * @param options Whether to include flagged content. Only pass true for a viewer allowed to see
	 * it, on a surface that follows the age-gate rule.
	 * @returns The case, or null when the server has no such case.
	 */
	public async getCase(
		guildId: string,
		caseId: number,
		options: { readonly includeContent?: boolean } = {}
	): Promise<CaseDetail | null> {
		const { database } = this._dependencies;
		const row = await database
			.selectFrom("DetectionCase")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", caseId)
			.executeTakeFirst();

		if (!row) return null;

		const [signals, events, actions] = await Promise.all([
			database
				.selectFrom("DetectionCaseSignal as link")
				.innerJoin("DetectionSignal as signal", join =>
					join
						.onRef("signal.guild_id", "=", "link.guild_id")
						.onRef("signal.id", "=", "link.signal_id")
				)
				.selectAll("signal")
				.select("link.weight")
				.where("link.guild_id", "=", guildId)
				.where("link.case_id", "=", caseId)
				.orderBy("signal.observed_at")
				.orderBy("signal.id")
				.execute(),
			database
				.selectFrom("DetectionCaseEvent")
				.selectAll()
				.where("guild_id", "=", guildId)
				.where("case_id", "=", caseId)
				.orderBy("created_at")
				.orderBy("id")
				.execute(),
			database
				.selectFrom("DetectionAction")
				.selectAll()
				.where("guild_id", "=", guildId)
				.where("case_id", "=", caseId)
				.orderBy("created_at")
				.orderBy("position")
				.orderBy("id")
				.execute()
		]);

		return {
			case: row,
			signals: signals.map(signal => ({
				...signal,
				content: options.includeContent ? signal.content : null,
				// A message with only files keeps empty text beside their links.
				hasContent:
					signal.content !== null &&
					!(
						typeof signal.content === "object" &&
						"text" in signal.content &&
						signal.content.text === ""
					)
			})),
			events,
			actions,
			coverage: coverageOf(
				events.flatMap(event => {
					if (event.type !== DetectionCaseEventType.CoverageGap) return [];

					const gap = CoverageGapSchema.safeParse(event.data);

					return gap.success ? [gap.data] : [];
				})
			)
		};
	}

	/**
	 * Reads how full a server's queue is, for the surfaces that show it.
	 *
	 * @param context The server's limits.
	 * @returns The open cases, the limit, and whether the queue is full.
	 */
	public async getQueue(context: DetectionGuildContext): Promise<QueueSummary> {
		const row = await this._dependencies.database
			.selectFrom("DetectionCase")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", context.guildId)
			.where("status", "=", DetectionCaseStatus.Open)
			.executeTakeFirstOrThrow();
		const openCount = Number(row.count);
		const limit = context.limit("open_cases");

		return { openCount, limit, isFull: openCount >= limit };
	}

	/**
	 * Lists messages that weren't scanned, and notes them on the open cases they concern.
	 *
	 * @param context The server's settings and limits.
	 * @param skips The messages.
	 * @returns Whether storage was too full to list some, and what the store uses.
	 */
	public async skip(
		context: DetectionGuildContext,
		skips: readonly SkippedMessage[]
	): Promise<{ isStorageFull: boolean; usedBytes: number }> {
		if (!context.config.enabled)
			return { isStorageFull: false, usedBytes: await this.usage(context.guildId) };

		return runForGuild(this._dependencies, context.guildId, async transaction => {
			// A case past its age takes no more notes.
			await expireOverdueCases(transaction, context);

			const { isStorageFull } = await recordSkips(transaction, context, skips);

			return { isStorageFull, usedBytes: transaction.usedBytes };
		});
	}

	/**
	 * Takes messages off the lists of those not scanned, as when they're scanned after all.
	 *
	 * @param guildId The server.
	 * @param messages The messages.
	 * @returns A promise that resolves once they're taken off.
	 */
	public unskip(
		guildId: string,
		messages: readonly Omit<SkippedMessage, "reason">[]
	): Promise<void> {
		return runForGuild(this._dependencies, guildId, transaction =>
			unlistSkips(transaction, messages)
		);
	}

	/**
	 * Reads the bytes a server's detection store uses.
	 *
	 * @param guildId The server.
	 * @returns The usage.
	 */
	public usage(guildId: string): Promise<number> {
		return readUsage(this._dependencies.database, guildId, UsageKind.Detection);
	}

	/**
	 * Validates and stores an observation's signals, within the server's detection quota.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's settings and limits.
	 * @param producer Who observed them.
	 * @param inputs The signals.
	 * @param storage Marked full when a signal is refused or loses its content.
	 * @returns Each signal's result, the stored signals, and the gaps they carried.
	 */
	private async _storeSignals(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		producer: SignalProducer,
		inputs: readonly SignalInput[],
		storage: StorageState
	): Promise<{ results: SignalResult[]; signals: ValidSignal[]; gaps: ReportedGap[] }> {
		const results: SignalResult[] = [];
		const signals: ValidSignal[] = [];
		const gaps: ReportedGap[] = [];
		const kinds = serverSignalKinds(
			this._dependencies.kinds,
			context.config,
			context.limit("custom_signals"),
			context.limit("plugin_apps")
		);

		for (const [index, input] of inputs.entries()) {
			const definition = kinds.get(input.kind);
			const validation = validateSignal({
				guildId: context.guildId,
				producer,
				input,
				definition,
				resolved: definition
					? resolveSignalKind(definition, context.config.signals[definition.kind])
					: null,
				now: transaction.now
			});

			if (!validation.ok) {
				results.push({ status: "rejected", reason: validation.reason });
				continue;
			}

			const { signal } = validation;
			const existing = await this._findDuplicate(transaction, signal);

			if (existing) {
				results.push({ status: "duplicate", signalId: existing });
				continue;
			}

			const facts = context.facts?.[index];
			const bytes = signalBytes({ ...signal, facts });
			const admission = admitSignal({
				usedBytes: transaction.usedBytes,
				quotaBytes: context.limit("detection_storage_bytes"),
				bytes: bytes.total,
				contentBytes: bytes.content
			});

			if (admission !== "full") storage.isFull = true;

			if (admission === "refused") {
				results.push({ status: "refused" });
				continue;
			}

			const keepsContent = admission === "full";
			const size = keepsContent ? bytes.total : bytes.total - bytes.content;
			const signalId = await nextId(transaction.trx, context.guildId, "DetectionSignal");

			await transaction.trx
				.insertInto("DetectionSignal")
				.values({
					guild_id: context.guildId,
					id: signalId,
					source: signal.source,
					producer: signal.producer,
					plugin_app_id: signal.pluginAppId,
					kind: signal.kind,
					subject_type: signal.subject.type,
					subject_id: signal.subject.id,
					member_id: signal.memberId,
					channel_id: signal.channelId,
					related: json(signal.related),
					confidence: signal.confidence,
					fallback: signal.fallback,
					evidence: json(signal.evidence),
					content: keepsContent && signal.content ? json(signal.content) : null,
					observed_at: signal.observedAt,
					expires_at: signal.expiresAt,
					idempotency_key: signal.idempotencyKey,
					plugin_kind_version: signal.kindVersion,
					facts: facts ? json(facts) : null,
					created_at: transaction.now,
					size,
					content_size: keepsContent ? bytes.content : 0
				})
				.execute();

			transaction.usedBytes += size;

			const missing = keepsContent
				? signal.gaps
				: [
						...signal.gaps,
						{ input: CONTENT_INPUT, reason: DetectionGapReason.StorageFull }
					];

			for (const gap of missing) {
				const reportedGap: ReportedGap = {
					...gap,
					subject: signal.subject,
					memberId: signal.memberId,
					observedAt: signal.observedAt,
					producer: signal.producer
				};

				await this._insertGap(transaction, reportedGap, signalId);
				gaps.push(reportedGap);
			}

			results.push({
				status: keepsContent ? "stored" : "stored_without_content",
				signalId
			});
			signals.push(signal);
		}

		return { results, signals, gaps };
	}

	/**
	 * Validates and stores the gaps an observation reports on their own.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's limits.
	 * @param producer Who reported them.
	 * @param inputs The gaps.
	 * @param storage Marked full when a gap doesn't fit.
	 * @returns The stored gaps, and how many were invalid.
	 */
	private async _storeGaps(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		producer: SignalProducer,
		inputs: readonly GapInput[],
		storage: StorageState
	): Promise<{ gaps: ReportedGap[]; rejected: number }> {
		const gaps: ReportedGap[] = [];
		let rejected = 0;

		for (const input of inputs) {
			const gap = validateGap(context.guildId, input, transaction.now);

			if (!gap) {
				rejected++;
				continue;
			}

			if (transaction.usedBytes + GAP_BYTES > context.limit("detection_storage_bytes")) {
				storage.isFull = true;
				continue;
			}

			const reportedGap = { ...gap, producer: producerName(producer) };

			await this._insertGap(transaction, reportedGap, null);
			gaps.push(reportedGap);
		}

		return { gaps, rejected };
	}

	/**
	 * Finds the stored signal a retry repeats.
	 *
	 * @param transaction The server's transaction.
	 * @param signal The signal.
	 * @returns The stored signal's ID, or null when it isn't a retry.
	 */
	private async _findDuplicate(
		transaction: GuildTransaction,
		signal: ValidSignal
	): Promise<number | null> {
		if (signal.idempotencyKey === null) return null;

		const row = await transaction.trx
			.selectFrom("DetectionSignal")
			.select("id")
			.where("guild_id", "=", transaction.guildId)
			.where("producer", "=", signal.producer)
			.where("idempotency_key", "=", signal.idempotencyKey)
			.executeTakeFirst();

		return row?.id ?? null;
	}

	/**
	 * Stores one coverage gap.
	 *
	 * @param transaction The server's transaction.
	 * @param gap The gap.
	 * @param signalId The signal that carried it, or null when it was reported on its own.
	 * @returns A promise that resolves once the gap is stored.
	 */
	private async _insertGap(
		transaction: GuildTransaction,
		gap: ReportedGap,
		signalId: number | null
	): Promise<void> {
		await transaction.trx
			.insertInto("DetectionGap")
			.values({
				guild_id: transaction.guildId,
				id: await nextId(transaction.trx, transaction.guildId, "DetectionGap"),
				signal_id: signalId,
				producer: gap.producer,
				subject_type: gap.subject.type,
				subject_id: gap.subject.id,
				member_id: gap.memberId,
				input: gap.input,
				reason: gap.reason,
				observed_at: gap.observedAt,
				created_at: transaction.now,
				size: GAP_BYTES
			})
			.execute();

		transaction.usedBytes += GAP_BYTES;
	}

	/**
	 * Approves a confirmed case's proposed actions. A moderator confirms the case as a whole, so
	 * they cover every signal it counted: ones attached since they were proposed, expired ones, and
	 * ones too uncertain to act on without review.
	 *
	 * @param transaction The server's transaction.
	 * @param caseId The case.
	 * @param moderatorId The moderator.
	 * @param isDeletionsOnly Whether only the proposed deletions run, since the moderator wasn't
	 * shown all of the case.
	 * @returns The details to record in the case's history.
	 */
	private async _confirmActions(
		transaction: GuildTransaction,
		caseId: number,
		moderatorId: string,
		isDeletionsOnly: boolean
	): Promise<Record<string, unknown>> {
		const counted = await transaction.trx
			.selectFrom("DetectionCaseSignal")
			.select("signal_id")
			.where("guild_id", "=", transaction.guildId)
			.where("case_id", "=", caseId)
			.where("weight", ">", 0)
			.orderBy("signal_id")
			.execute();
		const isWithheld = await this._holdsWithheld(transaction, caseId);

		// Nobody confirms content they haven't been shown, so only deletions run.
		if (isWithheld || isDeletionsOnly)
			await transaction.trx
				.updateTable("DetectionAction")
				.set({
					status: DetectionActionStatus.Cancelled,
					error_code: isWithheld ? WITHHELD_CONTENT_CODE : NOT_ALL_SHOWN_CODE
				})
				.where("guild_id", "=", transaction.guildId)
				.where("case_id", "=", caseId)
				.where("status", "=", DetectionActionStatus.Proposed)
				.where("type", "!=", DetectionActionType.DeleteContent)
				.execute();

		const approved = await transaction.trx
			.updateTable("DetectionAction")
			.set({
				status: DetectionActionStatus.Pending,
				decided_by_type: DetectionActorType.Moderator,
				decided_by_id: moderatorId,
				signal_ids: counted.map(link => link.signal_id)
			})
			.where("guild_id", "=", transaction.guildId)
			.where("case_id", "=", caseId)
			.where("status", "=", DetectionActionStatus.Proposed)
			.returning("id")
			.execute();

		return {
			verdict: "confirm",
			approved: approved.map(action => action.id),
			...(isWithheld ? { withheld_content: true } : {}),
			...(isDeletionsOnly ? { not_all_shown: true } : {})
		};
	}

	/**
	 * Checks whether a case holds anything its alert couldn't show.
	 *
	 * @param transaction The server's transaction.
	 * @param caseId The case.
	 * @returns Whether any of its signals withheld content.
	 */
	private async _holdsWithheld(transaction: GuildTransaction, caseId: number): Promise<boolean> {
		const signals = await transaction.trx
			.selectFrom("DetectionCaseSignal as link")
			.innerJoin("DetectionSignal as signal", join =>
				join
					.onRef("signal.guild_id", "=", "link.guild_id")
					.onRef("signal.id", "=", "link.signal_id")
			)
			.select("signal.evidence")
			.where("link.guild_id", "=", transaction.guildId)
			.where("link.case_id", "=", caseId)
			.execute();

		return signals.some(signal => isWithheldEvidence(signal.evidence));
	}

	/**
	 * Drops a dismissed case's unstarted actions and queues undos for completed ones.
	 *
	 * @param transaction The server's transaction.
	 * @param caseId The case.
	 * @param moderatorId The moderator.
	 * @returns The details to record in the case's history.
	 */
	private async _dismissActions(
		transaction: GuildTransaction,
		caseId: number,
		moderatorId: string
	): Promise<Record<string, unknown>> {
		const cancelled = await cancelActions(transaction, caseId, [
			DetectionActionStatus.Proposed,
			DetectionActionStatus.Pending
		]);
		const completed = await transaction.trx
			.selectFrom("DetectionAction")
			.select(["id", "type", "params"])
			.where("guild_id", "=", transaction.guildId)
			.where("case_id", "=", caseId)
			.where("status", "=", DetectionActionStatus.Succeeded)
			.where("undo_status", "is", null)
			.execute();
		const undoing = completed.filter(isReversible).map(action => action.id);

		if (undoing.length)
			await transaction.trx
				.updateTable("DetectionAction")
				.set({
					undo_status: DetectionUndoStatus.Pending,
					undo_requested_by: moderatorId
				})
				.where("guild_id", "=", transaction.guildId)
				.where("id", "in", undoing)
				.execute();

		return { verdict: "dismiss", cancelled, undoing };
	}
}

/**
 * Lists the case subjects new signals reach in one flow.
 *
 * @param context The server's signal settings.
 * @param flow The flow.
 * @param signals The new signals.
 * @returns The subjects, each once.
 */
function caseSubjects(
	context: DetectionGuildContext,
	flow: DetectionFlow,
	signals: readonly ValidSignal[]
): CaseSubject[] {
	const subjects = new Map<string, CaseSubject>();

	for (const signal of signals) {
		const isDisabled = context.config.signals[signal.kind]?.enabled === false;

		if (isDisabled || !flowListensTo(flow, signal)) continue;

		const subject = caseSubjectFor(flow, signal);

		subjects.set(subjectKey(subject), subject);
	}

	return [...subjects.values()];
}
