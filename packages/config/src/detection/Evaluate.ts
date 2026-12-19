import {
	DetectionActionStatus,
	DetectionActionType,
	DetectionCaseStatus,
	DetectionCloseReason
} from "@repaint/database";

import { alertBand } from "./Bands.js";
import { MODERATOR_FLAG_KIND } from "./ReportKinds.js";
import { analyzeFlow } from "./FlowAnalysis.js";
import { runFlowSteps, type FlowOutcome } from "./FlowRun.js";
import { decideOverflow, type QueueState } from "./Overflow.js";
import { actionableSignals, canActAutomatically, isEnforcement, selectLevel } from "./Review.js";
import { scoreSignals, type WeightedSignal } from "./Scoring.js";
import type { DetectionActionConfig, DetectionFlow, DetectionLevel } from "./Settings.js";
import { caseValues, signalValues } from "./Variables.js";

/**
 * The parts of an open case that evaluation reads.
 */
export interface OpenCaseState {
	/** The highest score it reached. */
	readonly peakScore: number;

	/** The highest band already alerted. */
	readonly alertedBand: number;

	/** The minimum score of the highest level decided, or 0. */
	readonly levelScore: number;

	/** The level held for what its conditions couldn't read, which never acts by itself. */
	readonly heldLevel?: number | null;

	/** Whether the case never acts or closes by itself. */
	readonly waitsForReview?: boolean;

	/** Whether a step has escalated the case. */
	readonly isEscalated?: boolean;

	/** The signals already attached, with the weights they attached with. */
	/** The custom signals the case already asked Jev about. */
	readonly asked?: readonly string[];

	readonly signals: readonly WeightedSignal[];
}

/**
 * An action a flow decided on.
 */
export interface PlannedAction {
	/** What it does. */
	readonly type: DetectionActionType;

	/** The action's settings, without its type. */
	readonly params: Record<string, unknown>;

	/** Its place in the level's list, which is the order actions run in. */
	readonly position: number;

	/** Pending actions run, and proposed ones wait for a moderator to confirm the case. */
	readonly status: typeof DetectionActionStatus.Pending | typeof DetectionActionStatus.Proposed;

	/**
	 * The signals that caused it. An action that acts on a member or their content by itself names
	 * only those that may justify that, and any other names every signal that counts.
	 */
	readonly signalIds: readonly number[];
}

/**
 * What a level decided for a case.
 */
export interface ActionDecision {
	/** The minimum score of the level. */
	readonly levelScore: number;

	/**
	 * `automatic` acts without review. `review` waits because the level is manual. `held` waits
	 * because the level is automatic but its signals don't meet the safety settings.
	 */
	readonly mode: "automatic" | "review" | "held";

	/** Whether earlier proposals are dropped in favor of this level's. */
	readonly replacesProposals: boolean;

	/** Whether the case's existing proposals now run. */
	readonly approvesProposals: boolean;

	/** The signals that justify running the existing proposals, when they now run. */
	readonly approvedSignalIds: readonly number[];

	/** The new actions. */
	readonly actions: readonly PlannedAction[];

	/** Whether a condition of the level couldn't be read. */
	readonly isUnread?: boolean;

	/** Whether the level's steps escalate the case. */
	readonly isEscalating?: boolean;

	/** Whether the level's steps close the case, doing nothing to the member. */
	readonly isClosing?: boolean;

	/** The flow the level's steps move the case to. */
	readonly route?: string | null;
}

/**
 * A case to create or change.
 */
export interface CaseChange {
	/** Marks a change. */
	readonly type: "change";

	/** Whether this opens a new case. */
	readonly opens: boolean;

	/** The signals to attach, with their weights. */
	readonly attach: readonly WeightedSignal[];

	/** The case's score after the change. */
	readonly score: number;

	/** The highest score it has reached. */
	readonly peakScore: number;

	/** The score's band. */
	readonly band: number;

	/** The highest band alerted, after the change. */
	readonly alertedBand: number;

	/** The new highest band to alert, or null when there's nothing new to alert. */
	readonly alertsBand: number | null;

	/** The minimum score of the highest level decided. */
	readonly levelScore: number;

	/** The level held for what couldn't be read, or null. */
	readonly heldLevel: number | null;

	/** Whether the case never acts or closes by itself from now on. */
	readonly waitsForReview: boolean;

	/** Whether this escalates a case that wasn't escalated. */
	readonly escalates: boolean;

	/** The flow the case is to move to, or null. */
	readonly route: string | null;

	/** When the next counting signal expires. */
	readonly nextExpiryAt: Date | null;

	/** The level decision, or null when no new level was reached. */
	readonly decision: ActionDecision | null;

	/** How the flow closes the case now, or null when it stays open. */
	readonly closes:
		| typeof DetectionCloseReason.FlowPolicy
		| typeof DetectionCloseReason.OverflowClosed
		| typeof DetectionCloseReason.ClosedByStep
		| null;

	/** The status the case ends up in. */
	readonly status: DetectionCaseStatus;

	/** Whether the flow's oldest open case must expire to make room. */
	readonly expiresOldest: boolean;

	/** Whether the queue was full, so the overflow rule applied. */
	readonly isQueueFull: boolean;
}

/**
 * What new signals mean for one flow and subject: a change, nothing, or a refusal because the queue
 * is full. Without a change, the signals stay unused.
 */
export type Evaluation =
	| CaseChange
	| { readonly type: "none"; readonly score: number }
	| { readonly type: "refused"; readonly score: number };

/**
 * Works out what new signals mean for one flow and subject: whether a case opens or changes, when
 * it alerts, which actions the flow decides on, and what happens while the queue is full. Only new
 * signals decide actions: when signals expire, use {@link scoreSignals} instead.
 *
 * @param data The flow, the open case if there is one, the new signals, the queue, and the time.
 * @returns What should change.
 */
export function evaluateSignals(data: {
	readonly flow: DetectionFlow;
	readonly openCase: OpenCaseState | null;

	/** Matching live signals that no case of this flow has used. */
	readonly candidates: readonly WeightedSignal[];

	readonly queue: QueueState;
	readonly now: Date;

	/** Whether what's arriving was moved or flagged by a moderator, so the case must wait. */
	readonly mustWait?: boolean;

	/** Whether what's arriving opens a case whatever the opening rule says: a moderator's flag. */
	readonly mustOpen?: boolean;
}): Evaluation {
	const { flow, openCase, candidates, queue, now } = data;
	// A case a person moved or flagged, or a step escalated, is a person's to close.
	const wasWaiting =
		data.mustWait === true ||
		openCase?.waitsForReview === true ||
		[...(openCase?.signals ?? []), ...candidates].some(
			signal => signal.kind === MODERATOR_FLAG_KIND.kind
		);
	const signals = [...(openCase?.signals ?? []), ...candidates];
	const scored = scoreSignals(signals, flow, now);

	if (!candidates.length || (!openCase && !scored.meetsOpenRule && !data.mustOpen))
		return { type: "none", score: scored.score };

	const level = selectLevel(flow.levels, scored.score);
	// A level reads the signal and member of whatever arrived last.
	const latest = candidates.reduce((newest, candidate) =>
		(candidate.context?.observedAt ?? now) >= (newest.context?.observedAt ?? now)
			? candidate
			: newest
	);
	const values = {
		...signalValues(latest),
		...caseValues({ score: scored.score, signals, isNew: !openCase, now })
	};
	const decision = decideActions({
		flow,
		level,
		openCase,
		signals,
		now,
		values,
		mustWait: wasWaiting,
		// An answer to a question asks none of its own.
		mayAsk: candidates.some(candidate => !candidate.isAnswer)
	});
	const escalates = decision?.isEscalating === true && openCase?.isEscalated !== true;
	const band = alertBand(scored.score, flow);
	const alertedBand = openCase?.alertedBand ?? 0;
	const change = {
		type: "change" as const,
		opens: !openCase,
		attach: candidates,
		score: scored.score,
		peakScore: Math.max(openCase?.peakScore ?? 0, scored.score),
		band,
		alertedBand: Math.max(alertedBand, band),
		alertsBand: band > alertedBand ? band : null,
		levelScore: Math.max(openCase?.levelScore ?? 0, decision?.levelScore ?? 0),
		heldLevel: decision?.isUnread ? decision.levelScore : (openCase?.heldLevel ?? null),
		waitsForReview: wasWaiting || decision?.isEscalating === true,
		escalates,
		route: decision?.route ?? null,
		nextExpiryAt: scored.nextExpiryAt,
		decision,
		expiresOldest: false,
		isQueueFull: false
	};

	if (decision?.mode === "automatic")
		return {
			...change,
			closes: decision.isClosing
				? DetectionCloseReason.ClosedByStep
				: DetectionCloseReason.FlowPolicy,
			status: DetectionCaseStatus.AutoResolved
		};

	const waiting = { ...change, closes: null, status: DetectionCaseStatus.Open };

	// A case that's already open already has its place in the queue.
	if (openCase) return waiting;

	switch (decideOverflow(flow.overflow, queue)) {
		case "admit":
			return waiting;

		case "expire_oldest":
			return { ...waiting, expiresOldest: true, isQueueFull: true };

		case "refuse":
			return { type: "refused", score: scored.score };

		case "close_automatically":
			// One that must wait for a person is turned away rather than closed.
			if (wasWaiting) return { type: "refused", score: scored.score };

			return {
				...change,
				route: null,
				decision: level ? closingDecision({ flow, level, signals, now, values }) : null,
				closes: DetectionCloseReason.OverflowClosed,
				status: DetectionCaseStatus.AutoResolved,
				isQueueFull: true
			};
	}
}

/**
 * Decides what a level means for a case. A case decides again only for a higher level than it
 * already decided, or for the same level once new signals let it act by itself.
 *
 * @param data The flow, the level reached, the open case, all its signals, the time, and what
 * the level's steps can read.
 * @returns The decision, or null when there's nothing new to decide.
 */
function decideActions(data: {
	readonly flow: DetectionFlow;
	readonly level: DetectionLevel | null;
	readonly openCase: OpenCaseState | null;
	readonly signals: readonly WeightedSignal[];
	readonly now: Date;
	readonly values: Readonly<Record<string, unknown>>;
	readonly mustWait: boolean;
	readonly mayAsk: boolean;
}): ActionDecision | null {
	const { flow, level, openCase, signals, now, values, mustWait } = data;
	const decided = openCase?.levelScore ?? 0;

	if (!level || level.min_score < decided) return null;

	const isSafe =
		!mustWait &&
		level.review === "automatic" &&
		canActAutomatically(flow, level, signals, now);

	// A level already decided keeps what it proposed then: its steps aren't read again. One held
	// for what it couldn't read stays held however sure later signals are.
	if (level.min_score === decided) {
		if (!isSafe || openCase?.heldLevel === decided) return null;

		return {
			levelScore: level.min_score,
			mode: "automatic",
			replacesProposals: false,
			approvesProposals: true,
			approvedSignalIds: idsOf(actionableSignals(flow, signals, now)),
			actions: []
		};
	}

	const outcome = runLevel(flow, level, values);
	const isUnread = outcome.unread.length > 0;
	// Closing does nothing to the member, so it needs no confidence, only that the case isn't a
	// person's to close and that the level read all it asked about.
	const isClosing = outcome.isClosed && !mustWait && !isUnread;
	// A level that couldn't read all it asks about, or hands the case to a person or another
	// flow, doesn't act on its own.
	const mayAct = isSafe && !isUnread && !outcome.isEscalated && !outcome.route;
	const mode =
		mayAct || isClosing ? "automatic" : level.review === "automatic" ? "held" : "review";

	return {
		levelScore: level.min_score,
		mode,
		replacesProposals: true,
		approvesProposals: false,
		approvedSignalIds: [],
		actions: planActions(
			{
				flow,
				actions: unasked(outcome.actions, openCase, data.mayAsk),
				signals,
				now,
				mayAct
			},
			type =>
				mayAct || !isEnforcement(type)
					? DetectionActionStatus.Pending
					: DetectionActionStatus.Proposed
		),
		isUnread,
		isEscalating: outcome.isEscalated,
		isClosing,
		route: isUnread ? null : outcome.route
	};
}

/**
 * Leaves out questions to Jev a case already asked, or that only answers prompted: each custom
 * signal is asked once a case.
 *
 * @param actions The level's actions.
 * @param openCase The open case, if any.
 * @param mayAsk Whether new signals other than answers arrived.
 * @returns The actions to plan.
 */
function unasked(
	actions: readonly DetectionActionConfig[],
	openCase: OpenCaseState | null,
	mayAsk: boolean
): DetectionActionConfig[] {
	const asked = new Set(openCase?.asked);

	return actions.filter(action => {
		if (action.type !== DetectionActionType.AskJev) return true;
		if (!mayAsk || asked.has(action.signal)) return false;

		asked.add(action.signal);

		return true;
	});
}

/**
 * Decides what a case the queue has no room for does as it closes. The level it reached counts as
 * automatic, but the safety settings still apply: a case that fails them only notifies and logs.
 *
 * @param data The flow, the level the case reached, its signals, the time, and what the level's
 * steps can read.
 * @returns The decision.
 */
function closingDecision(data: {
	readonly flow: DetectionFlow;
	readonly level: DetectionLevel;
	readonly signals: readonly WeightedSignal[];
	readonly now: Date;
	readonly values: Readonly<Record<string, unknown>>;
}): ActionDecision {
	const { flow, level, signals, now } = data;
	const outcome = runLevel(flow, level, data.values);
	const mayAct =
		canActAutomatically(flow, level, signals, now) &&
		!outcome.unread.length &&
		!outcome.isEscalated;

	return {
		levelScore: level.min_score,
		mode: mayAct ? "automatic" : "held",
		replacesProposals: true,
		approvesProposals: false,
		approvedSignalIds: [],
		// Nothing is asked about a case that's closing.
		actions: planActions({ flow, actions: outcome.actions, signals, now, mayAct }, type =>
			(mayAct || !isEnforcement(type)) && type !== DetectionActionType.AskJev
				? DetectionActionStatus.Pending
				: null
		),
		isUnread: outcome.unread.length > 0
	};
}

/**
 * Works out what a flow tells on a moderator's verdict. Its verdict steps only notify and log,
 * and read the case and the newest signal it still counts.
 *
 * @param data The flow, the verdict, the case's score and signals, and the time.
 * @returns The actions, ready to run.
 */
export function verdictActions(data: {
	readonly flow: DetectionFlow;
	readonly verdict: "confirmed" | "false_positive";
	readonly score: number;
	readonly signals: readonly WeightedSignal[];
	readonly now: Date;
}): PlannedAction[] {
	const { flow, signals, now } = data;
	const steps = analyzeFlow(flow).verdicts[data.verdict];

	if (!steps.length) return [];

	const latest = signals.reduce<WeightedSignal | undefined>(
		(newest, signal) =>
			(signal.context?.observedAt ?? now) >= (newest?.context?.observedAt ?? new Date(0))
				? signal
				: newest,
		undefined
	);
	const outcome = runFlowSteps(steps, {
		...(latest ? signalValues(latest) : {}),
		...caseValues({ score: data.score, signals, isNew: false, now })
	});

	return planActions({ flow, actions: outcome.actions, signals, now, mayAct: false }, type =>
		isEnforcement(type) ? null : DetectionActionStatus.Pending
	);
}

/**
 * Runs the steps of one of a flow's levels.
 *
 * @param flow The flow.
 * @param level One of its levels.
 * @param values What the steps can read.
 * @returns What they decided.
 */
function runLevel(
	flow: DetectionFlow,
	level: DetectionLevel,
	values: Readonly<Record<string, unknown>>
): FlowOutcome {
	const steps = analyzeFlow(flow).levels[flow.levels.indexOf(level)] ?? [];

	return runFlowSteps(steps, values);
}

/**
 * Turns the actions a level's steps took into planned ones.
 *
 * @param data The flow, the actions, the case's signals, the time, and whether they may act.
 * @param statusFor Gives each action's status, or null to leave it out.
 * @returns The planned actions, in the order the steps reached them.
 */
function planActions(
	data: {
		readonly flow: DetectionFlow;
		readonly actions: readonly DetectionActionConfig[];
		readonly signals: readonly WeightedSignal[];
		readonly now: Date;
		readonly mayAct: boolean;
	},
	statusFor: (type: DetectionActionConfig["type"]) => PlannedAction["status"] | null
): PlannedAction[] {
	const { flow, actions, signals, now, mayAct } = data;
	const counting = idsOf(signals.filter(signal => signal.weight > 0 && signal.expiresAt > now));
	const justifying = idsOf(actionableSignals(flow, signals, now));

	return actions.flatMap((action, position) => {
		const status = statusFor(action.type);

		if (!status) return [];

		const { type, ...params } = action;
		const signalIds = mayAct && isEnforcement(type) ? justifying : counting;

		return [{ type, params, position, status, signalIds }];
	});
}

/**
 * Lists signals' IDs.
 *
 * @param signals The signals.
 * @returns Their IDs, in order.
 */
function idsOf(signals: readonly WeightedSignal[]): number[] {
	return signals.map(signal => signal.id);
}
