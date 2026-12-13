import {
	ActionDecision,
	CaseChange,
	Evaluation,
	CaseSubject,
	DetectionFlow,
	MODERATOR_FLAG_KIND,
	DetectionSubject,
	QueueState,
	ValidGap,
	WeightedSignal,
	caseSubjectFor,
	evaluateSignals,
	hasScanConditions,
	readSignalFacts,
	resolveSignalKind,
	serverSignalKinds,
	sortArrivals,
	verdictActions,
	weighSignal,
	activePluginApps
} from "@repaint/config";
import {
	DetectionActionStatus,
	DetectionActionType,
	DetectionCase,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionGapReason,
	DetectionSubjectType,
	SignalSource,
	nextId,
	nextIds
} from "@repaint/database";
import { sql } from "kysely";
import {
	Actor,
	SYSTEM_ACTOR,
	cancelActions,
	closeCase,
	expireCase,
	flowActor,
	loadAttachedSignals,
	refreshCase,
	writeEvent,
	isAnswer
} from "@lib/detection/Cases.js";
import { GuildTransaction, json } from "@lib/detection/Transaction.js";
import {
	CASE_BYTES,
	actionBytes,
	CaseResult,
	DetectionGuildContext
} from "@lib/detection/Types.js";
import { noteSkipsOnNewCase } from "@lib/detection/Skips.js";

/**
 * The most unused signals one evaluation reads, newest first. It bounds the work a flood of signals
 * about one subject can cause; the rest stay unused.
 */
const MAX_CANDIDATES = 200;

/**
 * The most earlier coverage gaps a new case records.
 */
const MAX_OPENING_GAPS = 50;

/**
 * A gap with the producer that reported it.
 */
export type ReportedGap = ValidGap & { readonly producer: string };

/**
 * What one flow's evaluation of a subject did, and what it passed on.
 */
export interface EvaluationPass {
	/** Whether a case changed, the queue turned it away, or nothing happened. */
	readonly outcome: "none" | "refused" | "changed";

	/** The cases that opened or changed, a moved one's old case first. */
	readonly cases: readonly CaseResult[];

	/** Flows that were routed signals, to be evaluated next. */
	readonly followUps: readonly FlowSubject[];

	/** Flows whose route leads to a flow that's off or past the plan's limit. */
	readonly unrouted: readonly DetectionFlow[];

	/** Flows whose overflow rule applied. */
	readonly fullQueue: readonly DetectionFlow[];
}

/**
 * One flow and subject to evaluate.
 */
export interface FlowSubject {
	/** The flow. */
	readonly flow: DetectionFlow;

	/** The case subject. */
	readonly subject: CaseSubject;
}

/**
 * Why a case couldn't move.
 */
export type MoveRefusal = "off" | "differs" | "already_used" | "not_taken" | "queue_full";

/**
 * What moving a case did.
 */
export type MoveResult =
	| { readonly status: "moved"; readonly closed: DetectionCase; readonly pass: EvaluationPass }
	| { readonly status: "refused"; readonly why: MoveRefusal };

/**
 * An unused signal, ready to attach.
 */
type Candidate = WeightedSignal & {
	/** Who sent it. */
	readonly producer: string;

	/** The flows that have used it. */
	readonly usedBy: readonly string[];

	/** What it's about, for working out another flow's case subject. */
	readonly about: { readonly subject: DetectionSubject; readonly memberId: string | null };
};

/**
 * What a flow would do with a subject's unused signals.
 */
interface CasePlan {
	/** The flow. */
	readonly flow: DetectionFlow;

	/** The case subject. */
	readonly subject: CaseSubject;

	/** The flow's open case about it, if any. */
	readonly openCase: DetectionCase | undefined;

	/** The signals that count. */
	readonly candidates: readonly Candidate[];

	/** The signals the flow ignores. */
	readonly ignored: readonly Candidate[];

	/** The signals its arrival steps pass on, with where. */
	readonly routed: readonly { readonly candidate: Candidate; readonly target: DetectionFlow }[];

	/** Whether a route led to a flow that's off or past the plan's limit. */
	readonly isTargetMissing: boolean;

	/** Whether an arrival condition couldn't be read for a signal that counts. */
	readonly isUnread: boolean;

	/** What the flow's rules decided. */
	readonly evaluation: Evaluation;
}

/**
 * What a case should say once wasn't checked.
 */
interface CaseNote {
	/** What wasn't checked. */
	readonly input: string;

	/** Why. */
	readonly reason: DetectionGapReason;
}

/**
 * The input a case's note names when a flow's condition couldn't be read.
 */
const FLOW_CONDITIONS_INPUT = "flow_conditions";

/**
 * The input a case's note names when scan conditions leave some checks out.
 */
const SCAN_CONDITIONS_INPUT = "scan_conditions";

/**
 * The input a content case's note names when the server has no alert channel, so no media is
 * read.
 */
const SERVER_MEDIA_INPUT = "server_media";

/**
 * A case's scores and bands, as they're saved.
 */
interface CaseState {
	/** The score. */
	readonly score: number;

	/** The highest score it reached. */
	readonly peak_score: number;

	/** The score's band. */
	readonly band: number;

	/** The highest band alerted. */
	readonly alerted_band: number;

	/** The minimum score of the highest level decided. */
	readonly level_score: number;

	/** A level held for what its conditions couldn't read. */
	readonly held_level: number | null;

	/** Whether it never acts or closes by itself. */
	readonly waits_for_review: boolean;

	/** When a step escalated it, set only as it's escalated. */
	readonly escalated_at?: Date;

	/** When the next counting signal expires. */
	readonly next_expiry_at: Date | null;

	/** When it last changed. */
	readonly updated_at: Date;
}

/**
 * Names a subject, for grouping.
 *
 * @param subject The subject.
 * @returns The name.
 */
export function subjectKey(subject: DetectionSubject): string {
	return `${subject.type}:${subject.id}`;
}

/**
 * Gets the flows a server runs: those switched on, within its plan's limit.
 *
 * @param context The server's settings and limits.
 * @returns The flows.
 */
export function activeFlows(context: DetectionGuildContext): DetectionFlow[] {
	return context.config.flows
		.slice(0, context.limit("detection_flows"))
		.filter(flow => flow.enabled);
}

/**
 * Applies one flow to one case subject after new signals arrived for it.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param flow The flow.
 * @param subject The case's subject.
 * @returns What changed, and which flows now have signals routed to them to evaluate.
 */
export async function evaluateCase(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	flow: DetectionFlow,
	subject: CaseSubject
): Promise<EvaluationPass> {
	return commitPlan(transaction, context, await planCase(transaction, context, flow, subject));
}

/**
 * Opens or joins a case in one flow for a signal a moderator flagged. It opens whatever the flow's
 * opening rule says, and always waits for review.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param data The flow, the case subject, and the stored flag.
 * @returns What changed.
 */
export async function flagCase(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	data: {
		readonly flow: DetectionFlow;
		readonly subject: CaseSubject;
		readonly signalId: number;
	}
): Promise<EvaluationPass> {
	return commitPlan(
		transaction,
		context,
		await planCase(transaction, context, data.flow, data.subject, {
			arriving: [data.signalId],
			mustWait: true,
			isFlag: true
		})
	);
}

/**
 * Moves an open case to another flow, if that flow takes it under its own rules. Its signals
 * count there as new ones, and the case it leaves closes with nothing more proposed.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param data The case, the flow it moves to, and who's moving it. A moderator's move makes the
 * case wait for review wherever it goes.
 * @returns The move, or why the case stays.
 */
export async function moveCase(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	data: {
		readonly row: DetectionCase;
		readonly target: DetectionFlow;
		readonly actor: Actor;
		readonly isByHand: boolean;
	}
): Promise<MoveResult> {
	const { row, target, actor } = data;
	const source = context.config.flows.find(flow => flow.id === row.flow_id);

	// A case per author split into one per message, or the reverse, would half move.
	if (source && source.case_subject !== target.case_subject)
		return { status: "refused", why: "differs" };

	const live = await transaction.trx
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select(["signal.id", "signal.used_by_flows"])
		.where("link.guild_id", "=", transaction.guildId)
		.where("link.case_id", "=", row.id)
		.where("signal.expires_at", ">", transaction.now)
		.execute();
	const moving = live
		.filter(signal => !signal.used_by_flows.includes(target.id))
		.map(signal => signal.id);

	if (!moving.length) return { status: "refused", why: "already_used" };

	const plan = await planCase(
		transaction,
		context,
		target,
		{ type: row.subject_type, id: row.subject_id, memberId: row.member_id },
		{
			arriving: moving,
			mustWait: data.isByHand || row.waits_for_review,
			// The case it leaves frees the place it takes.
			freesPlace: true
		}
	);
	const { evaluation } = plan;

	if (
		evaluation.type !== "change" ||
		!evaluation.attach.some(signal => moving.includes(signal.id))
	)
		return {
			status: "refused",
			why: evaluation.type === "refused" ? "queue_full" : "not_taken"
		};

	await markRouted(transaction, target.id, moving);

	const cancelled = await cancelActions(transaction, row.id, [DetectionActionStatus.Proposed]);
	const closed = await closeCase(transaction, row, {
		status: DetectionCaseStatus.AutoResolved,
		reason: DetectionCloseReason.Routed,
		actor,
		data: { cancelled, to_flow: target.id }
	});
	const pass = await commitPlan(transaction, context, plan);
	const arrived = pass.cases[0];

	if (!arrived) return { status: "refused", why: "not_taken" };

	await writeEvent(transaction, closed, DetectionCaseEventType.Moved, actor, {
		to_case: arrived.caseId,
		to_flow: target.id,
		to_flow_name: target.name
	});

	const opened = await transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", arrived.caseId)
		.executeTakeFirstOrThrow();

	await writeEvent(transaction, opened, DetectionCaseEventType.Moved, actor, {
		from_case: row.id,
		from_flow: row.flow_id,
		from_flow_name: row.flow_name
	});

	return { status: "moved", closed, pass };
}

/**
 * Works out what a flow would do with a subject's unused signals, changing nothing but what
 * expiry already owed.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param flow The flow.
 * @param subject The case subject.
 * @param move For a case moving in or a flag: the signals arriving with it, whether it must wait
 * for a person, whether it frees a place in the queue as it leaves its old flow, and whether a
 * moderator is flagging, which opens a case whatever the opening rule says.
 * @returns The plan.
 */
async function planCase(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	flow: DetectionFlow,
	subject: CaseSubject,
	move: {
		readonly arriving?: readonly number[];
		readonly mustWait?: boolean;
		readonly freesPlace?: boolean;
		readonly isFlag?: boolean;
	} = {}
): Promise<CasePlan> {
	let openCase = await findOpenCase(transaction, flow.id, subject);

	// Expiry the maintenance job hasn't reached yet is recorded before anything is added.
	if (openCase?.next_expiry_at && openCase.next_expiry_at <= transaction.now)
		openCase = await refreshCase(transaction, context, openCase);

	const attached = openCase ? await loadAttachedSignals(transaction, openCase.id) : [];
	const arrived = await findUnusedSignals(transaction, context, flow, subject, move.arriving);
	// A moderator's flag skips the arrival steps, so none of them can drop or pass it on.
	const isFlag = (signal: Candidate): boolean => signal.kind === MODERATOR_FLAG_KIND.kind;
	const sorted = sortArrivals(
		flow,
		arrived.filter(signal => !isFlag(signal))
	);
	const candidates = [...sorted.counted, ...arrived.filter(isFlag)];
	const routed: { candidate: Candidate; target: DetectionFlow }[] = [];
	let isTargetMissing = false;

	for (const { candidate, flow: targetId } of sorted.routed) {
		const target = activeFlows(context).find(found => found.id === targetId);

		// A signal is never lost: one that can't be passed on counts here.
		if (!target || candidate.usedBy.includes(targetId)) {
			isTargetMissing ||= !target;
			candidates.push(candidate);
		} else {
			routed.push({ candidate, target });
		}
	}

	const queue = await readQueue(transaction, context, flow.id);
	const evaluation = evaluateSignals({
		flow,
		openCase: openCase
			? {
					peakScore: openCase.peak_score,
					alertedBand: openCase.alerted_band,
					levelScore: openCase.level_score,
					heldLevel: openCase.held_level,
					waitsForReview: openCase.waits_for_review,
					isEscalated: openCase.escalated_at !== null,
					asked: await askedSignals(transaction, openCase.id),
					signals: attached
				}
			: null,
		candidates,
		queue: move.freesPlace ? { ...queue, openCount: queue.openCount - 1 } : queue,
		now: transaction.now,
		mustWait: move.mustWait,
		mustOpen: move.isFlag
	});

	return {
		flow,
		subject,
		openCase,
		candidates,
		ignored: sorted.ignored,
		routed,
		isTargetMissing,
		isUnread: sorted.isUnread,
		evaluation
	};
}

/**
 * Saves a plan: marks what the flow ignored or passed on, applies the change, and moves the case
 * where a level's step routed it.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param plan The plan.
 * @returns What changed.
 */
async function commitPlan(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	plan: CasePlan
): Promise<EvaluationPass> {
	const { flow, subject, evaluation, candidates } = plan;
	const followUps: FlowSubject[] = [];
	const unrouted: DetectionFlow[] = plan.isTargetMissing ? [flow] : [];

	// An ignored or passed-on signal is used up for this flow, so its arrival steps never read
	// it again.
	await markUsed(
		transaction,
		flow,
		[...plan.ignored, ...plan.routed.map(entry => entry.candidate)].map(signal => signal.id)
	);

	for (const { candidate, target } of plan.routed) {
		await markRouted(transaction, target.id, [candidate.id]);
		followUps.push({ flow: target, subject: caseSubjectFor(target, candidate.about) });
	}

	if (evaluation.type !== "change")
		return { outcome: evaluation.type, cases: [], followUps, unrouted, fullQueue: [] };

	const isUnread = plan.isUnread || evaluation.decision?.isUnread === true;
	const notes: CaseNote[] = [...(await quietAppNotes(transaction, context, flow))];

	if (isUnread)
		notes.push({ input: FLOW_CONDITIONS_INPUT, reason: DetectionGapReason.Unavailable });

	// A check a condition left out gets no gap of its own, so each content case says once that
	// some are.
	const hasContent = candidates.some(candidate => candidate.source === SignalSource.Content);

	if (hasContent && hasScanConditions(context.config.content_analysis))
		notes.push({ input: SCAN_CONDITIONS_INPUT, reason: DetectionGapReason.Conditional });

	// Media is read only with an alert channel to view it in.
	if (hasContent && context.config.content_analysis.enabled && !context.config.alerts.webhook)
		notes.push({ input: SERVER_MEDIA_INPUT, reason: DetectionGapReason.Unsupported });

	const result = await applyChange(transaction, flow, subject, {
		openCase: plan.openCase,
		candidates,
		change: evaluation,
		notes
	});
	const pass: EvaluationPass = {
		outcome: "changed",
		cases: [result],
		followUps,
		unrouted,
		fullQueue: evaluation.isQueueFull ? [flow] : []
	};

	return evaluation.route && result.status === DetectionCaseStatus.Open
		? routeCase(transaction, context, pass, flow, evaluation.route)
		: pass;
}

/**
 * Moves a case a level's step routed, or records why it stays and holds it for review.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param pass What the flow's evaluation did.
 * @param flow The flow the case is in.
 * @param targetId The flow it's routed to.
 * @returns What changed, with the case it moved to.
 */
async function routeCase(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	pass: EvaluationPass,
	flow: DetectionFlow,
	targetId: string
): Promise<EvaluationPass> {
	const [first] = pass.cases;

	if (!first) return pass;

	const row = await transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", first.caseId)
		.executeTakeFirstOrThrow();
	const target = activeFlows(context).find(found => found.id === targetId);
	const moved: MoveResult = target
		? await moveCase(transaction, context, {
				row,
				target,
				actor: flowActor(flow.id),
				isByHand: false
			})
		: { status: "refused", why: "off" };

	if (moved.status === "moved")
		return {
			outcome: "changed",
			cases: [
				{ ...first, status: moved.closed.status, alertsBand: null },
				...moved.pass.cases
			],
			followUps: [...pass.followUps, ...moved.pass.followUps],
			unrouted: [...pass.unrouted, ...moved.pass.unrouted],
			fullQueue: [...pass.fullQueue, ...moved.pass.fullQueue]
		};

	// Held, so a later signal can't let the level act on a case that was meant to leave.
	await transaction.trx
		.updateTable("DetectionCase")
		.set({ held_level: row.level_score })
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", row.id)
		.execute();
	await writeEvent(transaction, row, DetectionCaseEventType.MoveRefused, flowActor(flow.id), {
		to_flow: targetId,
		to_flow_name: context.config.flows.find(found => found.id === targetId)?.name ?? null,
		why: moved.why
	});

	return {
		...pass,
		unrouted: moved.why === "off" ? [...pass.unrouted, flow] : pass.unrouted,
		fullQueue:
			moved.why === "queue_full" && target ? [...pass.fullQueue, target] : pass.fullQueue
	};
}

/**
 * Tells signals they were routed to a flow, which receives them whatever it listens to.
 *
 * @param transaction The server's transaction.
 * @param flowId The flow.
 * @param signalIds The signals.
 * @returns A promise that resolves once they're marked.
 */
async function markRouted(
	transaction: GuildTransaction,
	flowId: string,
	signalIds: readonly number[]
): Promise<void> {
	if (!signalIds.length) return;

	await transaction.trx
		.updateTable("DetectionSignal")
		.set({
			routed_to: sql<string[]>`array_append("routed_to", ${flowId})`,
			route_hops: sql<number>`"route_hops" + 1`
		})
		.where("guild_id", "=", transaction.guildId)
		.where("id", "in", [...signalIds])
		.execute();
}

/**
 * Queues what a case's flow tells on a moderator's verdict. Its verdict steps only notify and log.
 * They run when a moderator gives a verdict, from an alert or the dashboard, not when a flow
 * closes a case.
 *
 * @param transaction The server's transaction.
 * @param context The server's flows.
 * @param row The case, as the review closed it.
 * @param verdict The verdict.
 * @returns A promise that resolves once the actions are queued.
 */
/**
 * Notes each plugin app the flow listens to that hasn't been heard from lately, as not checked.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param flow The flow.
 * @returns The notes.
 */
async function quietAppNotes(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	flow: DetectionFlow
): Promise<CaseNote[]> {
	const apps = activePluginApps(context.config, context.limit("plugin_apps")).filter(
		app =>
			app.kinds.length &&
			(flow.listens.sources.includes(SignalSource.Plugin) ||
				app.kinds.some(kind => flow.listens.kinds.includes(kind.kind)))
	);

	if (!apps.length) return [];

	const since = new Date(
		transaction.now.getTime() - context.config.plugins.quiet_after_minutes * 60_000
	);
	const heard = await transaction.trx
		.selectFrom("PluginAppState")
		.select("app_id")
		.where("guild_id", "=", transaction.guildId)
		.where(
			"app_id",
			"in",
			apps.map(app => app.id)
		)
		.where("heard_at", ">", since)
		.execute();
	const present = new Set(heard.map(row => row.app_id));

	return apps
		.filter(app => !present.has(app.id))
		.map(app => ({ input: `plugin.${app.id}`, reason: DetectionGapReason.Unavailable }));
}

export async function queueVerdictActions(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	row: DetectionCase,
	verdict: "confirmed" | "false_positive"
): Promise<void> {
	const flow = context.config.flows.find(found => found.id === row.flow_id);

	if (!flow) return;

	const actions = verdictActions({
		flow,
		verdict,
		score: row.score,
		signals: await loadAttachedSignals(transaction, row.id),
		now: transaction.now
	});

	if (!actions.length) return;

	await applyDecision(transaction, row, {
		levelScore: 0,
		mode: "automatic",
		replacesProposals: false,
		approvesProposals: false,
		approvedSignalIds: [],
		actions
	});
}

/**
 * Records new gaps in the history of the open cases they're about, so each shows what wasn't
 * checked for as long as it exists.
 *
 * @param transaction The server's transaction.
 * @param context The server's flows, which decide what each case is about.
 * @param gaps The new gaps.
 * @returns A promise that resolves once every gap is recorded.
 */
export async function recordGapsOnOpenCases(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	gaps: readonly ReportedGap[]
): Promise<void> {
	for (const gap of gaps) {
		const { memberId, subject } = gap;
		const cases = await transaction.trx
			.selectFrom("DetectionCase")
			.selectAll()
			.where("guild_id", "=", transaction.guildId)
			.where("status", "=", DetectionCaseStatus.Open)
			.where(eb =>
				eb.or([
					eb.and([
						eb("subject_type", "=", subject.type),
						eb("subject_id", "=", subject.id)
					]),
					...(memberId ? [eb("member_id", "=", memberId)] : [])
				])
			)
			.execute();

		for (const row of cases) {
			const flow = context.config.flows.find(candidate => candidate.id === row.flow_id);
			const about = caseSubjectFor(flow ?? { case_subject: "member" }, gap);

			if (isSameSubject(about, { type: row.subject_type, id: row.subject_id }))
				await writeGapEvent(transaction, row, gap, gap.producer, gap.observedAt);
		}
	}
}

/**
 * Compares two subjects.
 *
 * @param first One subject.
 * @param second The other.
 * @returns Whether they're the same.
 */
function isSameSubject(first: DetectionSubject, second: DetectionSubject): boolean {
	return first.type === second.type && first.id === second.id;
}

/**
 * Records one gap in a case's history.
 *
 * @param transaction The server's transaction.
 * @param row The case.
 * @param gap What wasn't checked, and why.
 * @param producer Who reported it.
 * @param observedAt When the check ran.
 * @returns A promise that resolves once the entry is written.
 */
async function writeGapEvent(
	transaction: GuildTransaction,
	row: DetectionCase,
	gap: { readonly input: string; readonly reason: ValidGap["reason"] },
	producer: string,
	observedAt: Date
): Promise<void> {
	await writeEvent(transaction, row, DetectionCaseEventType.CoverageGap, SYSTEM_ACTOR, {
		input: gap.input,
		reason: gap.reason,
		producer,
		observed_at: observedAt.toISOString()
	});
}

/**
 * Finds a flow's open case about a subject.
 *
 * @param transaction The server's transaction.
 * @param flowId The flow.
 * @param subject The subject.
 * @returns The case, if there's one.
 */
function findOpenCase(
	transaction: GuildTransaction,
	flowId: string,
	subject: DetectionSubject
): Promise<DetectionCase | undefined> {
	return transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("flow_id", "=", flowId)
		.where("subject_type", "=", subject.type)
		.where("subject_id", "=", subject.id)
		.where("status", "=", DetectionCaseStatus.Open)
		.executeTakeFirst();
}

/**
 * Reads the live signals a flow receives about a case subject that none of its cases has used.
 *
 * @param transaction The server's transaction.
 * @param context The server's signal settings.
 * @param flow The flow.
 * @param subject The case's subject.
 * @returns The signals, newest first, with their weights.
 */
async function findUnusedSignals(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	flow: DetectionFlow,
	subject: CaseSubject,
	arriving: readonly number[] = []
): Promise<Candidate[]> {
	const gathersMessages =
		subject.type === DetectionSubjectType.Member && flow.case_subject === "member";
	const { sources, kinds } = flow.listens;
	const rows = await transaction.trx
		.selectFrom("DetectionSignal")
		.select([
			"id",
			"kind",
			"source",
			"producer",
			"confidence",
			"fallback",
			"expires_at",
			"member_id",
			"channel_id",
			"observed_at",
			"facts",
			"evidence",
			"subject_type",
			"subject_id",
			"used_by_flows"
		])
		.where("guild_id", "=", transaction.guildId)
		.where("expires_at", ">", transaction.now)
		.where(sql<boolean>`not (${flow.id} = any("used_by_flows"))`)
		.where(eb =>
			gathersMessages
				? eb.and([
						eb("member_id", "=", subject.id),
						eb("subject_type", "in", [
							DetectionSubjectType.Member,
							DetectionSubjectType.Message
						])
					])
				: eb.and([
						eb("subject_type", "=", subject.type),
						eb("subject_id", "=", subject.id)
					])
		)
		// A moderator's flag is read only by a flow it was given to, whatever flows listen to.
		.where(eb =>
			eb.or([
				eb("kind", "!=", MODERATOR_FLAG_KIND.kind),
				eb(sql<boolean>`${flow.id} = any("routed_to")`, "=", true),
				...(arriving.length ? [eb("id", "in", [...arriving])] : [])
			])
		)
		.where(eb =>
			eb.or([
				...(sources.length ? [eb("source", "in", [...sources])] : []),
				...(kinds.length ? [eb("kind", "in", [...kinds])] : []),
				eb(sql<boolean>`${flow.id} = any("routed_to")`, "=", true),
				...(arriving.length ? [eb("id", "in", [...arriving])] : [])
			])
		)
		.orderBy("observed_at", "desc")
		.orderBy("id", "desc")
		.limit(MAX_CANDIDATES)
		.execute();

	const serverKinds = serverSignalKinds(
		transaction.dependencies.kinds,
		context.config,
		context.limit("custom_signals"),
		context.limit("plugin_apps")
	);

	return rows.flatMap(row => {
		const definition = serverKinds.get(row.kind);

		if (!definition) return [];

		const resolved = resolveSignalKind(definition, context.config.signals[row.kind]);

		if (!resolved.enabled) return [];

		return [
			{
				id: row.id,
				kind: row.kind,
				source: row.source,
				producer: row.producer,
				confidence: row.confidence,
				fallback: row.fallback,
				expiresAt: row.expires_at,
				isAnswer: isAnswer(row.evidence),
				weight: weighSignal(row, resolved),
				usedBy: row.used_by_flows,
				about: {
					subject: { type: row.subject_type, id: row.subject_id },
					memberId: row.member_id
				},
				context: {
					memberId: row.member_id,
					channelId: row.channel_id,
					observedAt: row.observed_at,
					facts: readSignalFacts(row.facts)
				}
			}
		];
	});
}

/**
 * Reads how full the server's queue is.
 *
 * @param transaction The server's transaction.
 * @param context The server's limits.
 * @param flowId The flow that may open a case.
 * @returns The queue's state.
 */
async function readQueue(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	flowId: string
): Promise<QueueState> {
	const row = await transaction.trx
		.selectFrom("DetectionCase")
		.select(eb => [
			eb.fn.countAll<string>().as("open"),
			eb.fn.countAll<string>().filterWhere("flow_id", "=", flowId).as("of_flow")
		])
		.where("guild_id", "=", transaction.guildId)
		.where("status", "=", DetectionCaseStatus.Open)
		.executeTakeFirstOrThrow();

	return {
		openCount: Number(row.open),
		limit: context.limit("open_cases"),
		hasOpenCaseOfFlow: Number(row.of_flow) > 0
	};
}

/**
 * Saves what the rules decided about a case.
 *
 * @param transaction The server's transaction.
 * @param flow The flow.
 * @param subject The case's subject.
 * @param data The open case if there is one, the signals to attach, and the change.
 * @returns What happened to the case.
 */
async function applyChange(
	transaction: GuildTransaction,
	flow: DetectionFlow,
	subject: CaseSubject,
	data: {
		readonly openCase: DetectionCase | undefined;
		readonly candidates: readonly Candidate[];
		readonly change: CaseChange;
		readonly notes: readonly CaseNote[];
	}
): Promise<CaseResult> {
	const { change } = data;
	const actor = flowActor(flow.id);
	const expiredCaseId = change.expiresOldest ? await expireOldestCase(transaction, flow) : null;
	const state: CaseState = {
		score: change.score,
		peak_score: change.peakScore,
		band: change.band,
		alerted_band: change.alertedBand,
		level_score: change.levelScore,
		held_level: change.heldLevel,
		waits_for_review: change.waitsForReview,
		...(change.escalates ? { escalated_at: transaction.now } : {}),
		next_expiry_at: change.nextExpiryAt,
		updated_at: transaction.now
	};
	let row = data.openCase
		? await transaction.trx
				.updateTable("DetectionCase")
				.set(state)
				.where("guild_id", "=", transaction.guildId)
				.where("id", "=", data.openCase.id)
				.returningAll()
				.executeTakeFirstOrThrow()
		: await openCase(transaction, flow, subject, state, data.candidates);

	await attachSignals(transaction, row, flow, data.candidates);
	await noteOnce(transaction, row, flow, data.notes);

	if (change.alertsBand !== null)
		await writeEvent(transaction, row, DetectionCaseEventType.BandRaised, actor, {
			band: change.alertsBand
		});

	if (change.escalates)
		await writeEvent(transaction, row, DetectionCaseEventType.Escalated, actor, {});

	if (change.decision) await applyDecision(transaction, row, change.decision);

	if (change.closes)
		row = await closeCase(transaction, row, {
			status: DetectionCaseStatus.AutoResolved,
			reason: change.closes,
			actor
		});

	return {
		flowId: flow.id,
		caseId: row.id,
		isNew: change.opens,
		status: row.status,
		score: row.score,
		alertsBand: change.alertsBand,
		expiredCaseId,
		isQueueFull: change.isQueueFull,
		escalates: change.escalates
	};
}

/**
 * Expires the flow's oldest open case to make room.
 *
 * @param transaction The server's transaction.
 * @param flow The flow.
 * @returns The expired case's ID.
 */
async function expireOldestCase(
	transaction: GuildTransaction,
	flow: DetectionFlow
): Promise<number> {
	const oldest = await transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("flow_id", "=", flow.id)
		.where("status", "=", DetectionCaseStatus.Open)
		.orderBy("opened_at")
		.orderBy("id")
		.limit(1)
		.executeTakeFirstOrThrow();

	await expireCase(
		transaction,
		oldest,
		DetectionCloseReason.OverflowExpired,
		flowActor(flow.id)
	);

	return oldest.id;
}

/**
 * Creates an open case and records the gaps and skipped messages already known about its subject.
 *
 * @param transaction The server's transaction.
 * @param flow The flow.
 * @param subject The case's subject.
 * @param state The case's scores and bands.
 * @param candidates The signals it opens with.
 * @returns The new case.
 */
async function openCase(
	transaction: GuildTransaction,
	flow: DetectionFlow,
	subject: CaseSubject,
	state: CaseState,
	candidates: readonly Candidate[]
): Promise<DetectionCase> {
	const row = await transaction.trx
		.insertInto("DetectionCase")
		.values({
			...state,
			guild_id: transaction.guildId,
			id: await nextId(transaction.trx, transaction.guildId, "DetectionCase"),
			flow_id: flow.id,
			flow_name: flow.name,
			subject_type: subject.type,
			subject_id: subject.id,
			member_id: subject.memberId,
			status: DetectionCaseStatus.Open,
			opened_at: transaction.now,
			size: CASE_BYTES
		})
		.returningAll()
		.executeTakeFirstOrThrow();

	transaction.usedBytes += CASE_BYTES;
	transaction.totals.opened(row);

	await writeEvent(transaction, row, DetectionCaseEventType.Opened, flowActor(flow.id), {
		flow_name: flow.name,
		subject_type: subject.type,
		subject_id: subject.id
	});

	const gaps = await transaction.trx
		.selectFrom("DetectionGap")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where(eb =>
			eb.or([
				eb.and([
					eb("subject_type", "=", subject.type),
					eb("subject_id", "=", subject.id)
				]),
				...(subject.type === DetectionSubjectType.Member
					? [eb("member_id", "=", subject.id)]
					: [])
			])
		)
		.orderBy("observed_at", "desc")
		.orderBy("id", "desc")
		.limit(MAX_OPENING_GAPS)
		.execute();

	for (const gap of gaps.reverse()) {
		const about = caseSubjectFor(flow, {
			subject: { type: gap.subject_type, id: gap.subject_id },
			memberId: gap.member_id
		});

		if (isSameSubject(about, subject))
			await writeGapEvent(transaction, row, gap, gap.producer, gap.observed_at);
	}

	await noteSkipsOnNewCase(
		transaction,
		row,
		candidates.map(candidate => candidate.id),
		flow.case_subject === "member"
	);

	return row;
}

/**
 * Lists the custom signals a case already asked Jev about.
 *
 * @param transaction The server's transaction.
 * @param caseId The case.
 * @returns The signals' IDs.
 */
async function askedSignals(transaction: GuildTransaction, caseId: number): Promise<string[]> {
	const rows = await transaction.trx
		.selectFrom("DetectionAction")
		.select("params")
		.where("guild_id", "=", transaction.guildId)
		.where("case_id", "=", caseId)
		.where("type", "=", DetectionActionType.AskJev)
		.execute();

	return rows.flatMap(row => {
		const signal: unknown =
			typeof row.params === "object" && row.params !== null
				? Reflect.get(row.params, "signal")
				: undefined;

		return typeof signal === "string" ? [signal] : [];
	});
}

/**
 * Attaches signals to a case, marking them used by its flow.
 *
 * @param transaction The server's transaction.
 * @param row The case.
 * @param flow The flow.
 * @param signals The signals.
 * @returns A promise that resolves once they're attached.
 */
async function attachSignals(
	transaction: GuildTransaction,
	row: DetectionCase,
	flow: DetectionFlow,
	signals: readonly Candidate[]
): Promise<void> {
	const { trx, guildId, now } = transaction;

	await trx
		.insertInto("DetectionCaseSignal")
		.values(
			signals.map(signal => ({
				guild_id: guildId,
				case_id: row.id,
				signal_id: signal.id,
				flow_id: flow.id,
				weight: signal.weight,
				attached_at: now
			}))
		)
		.execute();

	await markUsed(
		transaction,
		flow,
		signals.map(signal => signal.id)
	);

	for (const signal of signals)
		await writeEvent(
			transaction,
			row,
			DetectionCaseEventType.SignalAttached,
			flowActor(flow.id),
			{
				signal_id: signal.id,
				kind: signal.kind,
				source: signal.source,
				producer: signal.producer,
				confidence: signal.confidence,
				fallback: signal.fallback,
				weight: signal.weight,
				expires_at: signal.expiresAt.toISOString()
			}
		);
}

/**
 * Saves a level's decision: its new actions, and what happens to earlier proposals.
 *
 * @param transaction The server's transaction.
 * @param row The case.
 * @param decision The decision.
 * @returns A promise that resolves once the decision is saved.
 */
async function applyDecision(
	transaction: GuildTransaction,
	row: DetectionCase,
	decision: ActionDecision
): Promise<void> {
	const { trx, guildId, now } = transaction;
	const actor = flowActor(row.flow_id);
	const cancelled = decision.replacesProposals
		? await cancelActions(transaction, row.id, [DetectionActionStatus.Proposed])
		: [];
	const approved = decision.approvesProposals
		? await trx
				.updateTable("DetectionAction")
				.set({
					status: DetectionActionStatus.Pending,
					decided_by_type: actor.type,
					decided_by_id: actor.id,
					signal_ids: [...decision.approvedSignalIds]
				})
				.where("guild_id", "=", guildId)
				.where("case_id", "=", row.id)
				.where("status", "=", DetectionActionStatus.Proposed)
				.returning("id")
				.execute()
		: [];
	const actionIds = await nextIds(
		transaction.trx,
		guildId,
		"DetectionAction",
		decision.actions.length
	);
	const actions = decision.actions.map((action, index) => ({
		...action,
		id: actionIds[index]!,
		size: actionBytes(action.params)
	}));

	if (actions.length) {
		await trx
			.insertInto("DetectionAction")
			.values(
				actions.map(action => ({
					guild_id: guildId,
					id: action.id,
					case_id: row.id,
					flow_id: row.flow_id,
					level_score: decision.levelScore,
					position: action.position,
					type: action.type,
					params: json(action.params),
					status: action.status,
					signal_ids: [...action.signalIds],
					decided_by_type: actor.type,
					decided_by_id: actor.id,
					created_at: now,
					size: action.size
				}))
			)
			.execute();

		transaction.usedBytes += actions.reduce((total, action) => total + action.size, 0);
	}

	await writeEvent(transaction, row, DetectionCaseEventType.ActionsDecided, actor, {
		level_score: decision.levelScore,
		mode: decision.mode,
		actions: actions.map(({ id, type, status }) => ({ id, type, status })),
		approved: approved.map(action => action.id),
		cancelled
	});
}

/**
 * Records in a case's history what it should say wasn't checked, unless it already does.
 *
 * @param transaction The server's transaction.
 * @param row The case.
 * @param flow The flow that noticed.
 * @param notes What wasn't checked, and why.
 * @returns A promise that resolves once they're written.
 */
async function noteOnce(
	transaction: GuildTransaction,
	row: DetectionCase,
	flow: DetectionFlow,
	notes: readonly CaseNote[]
): Promise<void> {
	if (!notes.length) return;

	const known = await transaction.trx
		.selectFrom("DetectionCaseEvent")
		.select(sql<string | null>`"data"->>'input'`.as("input"))
		.where("guild_id", "=", transaction.guildId)
		.where("case_id", "=", row.id)
		.where("type", "=", DetectionCaseEventType.CoverageGap)
		.where(sql<boolean>`"data"->>'input' in (${sql.join(notes.map(note => note.input))})`)
		.execute();
	const said = new Set(known.map(event => event.input));

	for (const note of notes)
		if (!said.has(note.input))
			await writeGapEvent(transaction, row, note, `flow:${flow.id}`, transaction.now);
}

/**
 * Marks signals as used by a flow, so they never count for it again.
 *
 * @param transaction The server's transaction.
 * @param flow The flow.
 * @param signalIds The signals.
 * @returns A promise that resolves once they're marked.
 */
async function markUsed(
	transaction: GuildTransaction,
	flow: DetectionFlow,
	signalIds: readonly number[]
): Promise<void> {
	if (!signalIds.length) return;

	await transaction.trx
		.updateTable("DetectionSignal")
		.set({ used_by_flows: sql<string[]>`array_append("used_by_flows", ${flow.id})` })
		.where("guild_id", "=", transaction.guildId)
		.where("id", "in", [...signalIds])
		.execute();
}
