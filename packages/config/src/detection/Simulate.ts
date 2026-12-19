import {
	DetectionActionStatus,
	DetectionActionType,
	DetectionCaseStatus,
	type DetectionSubjectType,
	type SignalSource
} from "@repaint/database";

import { sortArrivals } from "./Arrival.js";
import { evaluateSignals, type CaseChange, type OpenCaseState } from "./Evaluate.js";
import { resolveSignalKind, type SignalKindRegistry } from "./Kinds.js";
import { MAX_ROUTE_HOPS } from "./Routes.js";
import {
	caseSubjectFor,
	flowListensTo,
	weighSignal,
	type CaseSubject,
	type WeightedSignal
} from "./Scoring.js";
import type { DetectionConfig, DetectionFlow } from "./Settings.js";
import type { SignalFacts } from "./Variables.js";

/**
 * The most unused signals one evaluation reads, as in the bot.
 */
const MAX_CANDIDATES = 200;

/**
 * A stored signal, as a test run reads it.
 */
export interface StoredForSimulation {
	/** The signal's ID. */
	readonly id: number;

	/** Its kind. */
	readonly kind: string;

	/** Where it came from. */
	readonly source: SignalSource;

	/** How sure its producer was. */
	readonly confidence: number;

	/** Whether a fallback model produced it. */
	readonly fallback: boolean;

	/** What it's about. */
	readonly subject: { readonly type: DetectionSubjectType; readonly id: string };

	/** The member it's about or belongs to. */
	readonly memberId: string | null;

	/** The channel it's about. */
	readonly channelId: string | null;

	/** When it was observed. */
	readonly observedAt: Date;

	/** When it stops counting. */
	readonly expiresAt: Date;

	/** What was gathered about it for conditions. */
	readonly facts: SignalFacts | null;

	/** Whether it answers a question a flow asked Jev. */
	readonly isAnswer?: boolean;
}

/**
 * One action a case would have taken or proposed.
 */
export interface SimulatedAction {
	/** The action. */
	readonly type: DetectionActionType;

	/** Its settings. */
	readonly params: Record<string, unknown>;

	/** Whether it would have waited for a moderator. */
	readonly isProposed: boolean;
}

/**
 * A case a flow would have opened.
 */
export interface SimulatedCase {
	/** The flow. */
	readonly flowId: string;

	/** The flow's name. */
	readonly flowName: string;

	/** What it's about. */
	readonly subject: CaseSubject;

	/** The highest score it reached. */
	readonly peakScore: number;

	/** The highest level decided, or 0. */
	readonly levelScore: number;

	/** How it ended up. */
	readonly status: "waiting" | "acted" | "closed" | "moved" | "expired";

	/** Whether a step escalated it. */
	readonly isEscalated: boolean;

	/** Whether a condition couldn't be read for it. */
	readonly isUnread: boolean;

	/** What it would have done or proposed, in the order decided. */
	readonly actions: readonly SimulatedAction[];

	/** When it would have opened. */
	readonly openedAt: Date;
}

/**
 * What a test run found.
 */
export interface Simulation {
	/** The cases the flows would have opened. */
	readonly cases: readonly SimulatedCase[];

	/** How many signals arrival steps ignored. */
	readonly ignored: number;

	/** How many signals arrival steps passed to another flow. */
	readonly routed: number;

	/** How many times a full queue turned a case away. */
	readonly refused: number;
}

/**
 * Runs flows over signals a server already stored, to show what they would have done, following
 * the bot's rules in memory: nothing is stored, and no signal is used up. Every signal is taken as
 * unused, and nothing is reviewed, so cases that would wait stay open and count against the queue.
 *
 * @param data The server's settings, the flows, how kinds count, the signals, and the open case
 * limit.
 * @returns What the flows would have done.
 */
export function simulateFlows(data: {
	readonly config: DetectionConfig;
	readonly flows: readonly DetectionFlow[];
	readonly kinds: SignalKindRegistry;
	readonly signals: readonly StoredForSimulation[];
	readonly openCaseLimit: number;
}): Simulation {
	return new FlowSimulation(data).run();
}

/**
 * A signal weighed for one flow, with what it's about.
 */
type Candidate = WeightedSignal & { readonly about: StoredForSimulation };

/**
 * A case still open in a test run.
 */
interface OpenCase {
	/** What's shown of it. */
	result: SimulatedCase;

	/** What evaluation reads of it. */
	state: OpenCaseState;

	/** Its signals. */
	signals: readonly WeightedSignal[];

	/** What it would have taken or proposed. */
	actions: SimulatedAction[];
}

/**
 * A flow and a case subject to evaluate.
 */
interface Work {
	/** The flow. */
	readonly flow: DetectionFlow;

	/** The case subject. */
	readonly subject: CaseSubject;
}

/**
 * A case moving to another flow.
 */
interface Move {
	/** Its signals that the flow hasn't used. */
	readonly signals: readonly Candidate[];

	/** Whether it must wait for a moderator. */
	readonly mustWait: boolean;
}

/**
 * One test run. It's a second copy of how the bot walks signals through flows, over the same
 * rules, so each rule that changes that walk needs a test on both.
 */
class FlowSimulation {
	/**
	 * The cases opened, in order.
	 */
	private readonly _cases: OpenCase[] = [];

	/**
	 * The cases still open, by flow and subject.
	 */
	private readonly _open = new Map<string, OpenCase>();

	/**
	 * The signals each flow has used.
	 */
	private readonly _used: Map<string, Set<number>>;

	/**
	 * The signals each flow was given about each case subject.
	 */
	private readonly _waiting = new Map<string, StoredForSimulation[]>();

	/**
	 * The flows, by ID.
	 */
	private readonly _byId: Map<string, DetectionFlow>;

	/**
	 * The signals, by ID.
	 */
	private readonly _stored: Map<number, StoredForSimulation>;

	/**
	 * How many signals were ignored, passed on, and turned away.
	 */
	private readonly _totals = { ignored: 0, routed: 0, refused: 0 };

	/**
	 * What the run reads.
	 */
	private readonly _data: Parameters<typeof simulateFlows>[0];

	/**
	 * @param data What the run reads.
	 */
	public constructor(data: Parameters<typeof simulateFlows>[0]) {
		this._data = data;
		this._byId = new Map(data.flows.map(flow => [flow.id, flow]));
		this._used = new Map(data.flows.map(flow => [flow.id, new Set<number>()]));
		this._stored = new Map(data.signals.map(signal => [signal.id, signal]));
	}

	/**
	 * Runs every signal through the flows, in the order they were observed.
	 *
	 * @returns What the flows would have done.
	 */
	public run(): Simulation {
		const ordered = [...this._data.signals].sort(
			(first, second) => first.observedAt.getTime() - second.observedAt.getTime()
		);

		for (const signal of ordered) {
			const now = signal.observedAt;
			let work: Work[] = this._data.flows
				.filter(flow => flow.enabled && flowListensTo(flow, signal))
				.map(flow => ({ flow, subject: caseSubjectFor(flow, signal) }));

			for (const { flow } of work) this._give(flow, signal);

			for (let pass = 0; work.length && pass <= MAX_ROUTE_HOPS; pass++)
				work = work.flatMap(
					({ flow, subject }) => this._evaluate(flow, subject, now).next
				);
		}

		return { cases: this._cases.map(entry => entry.result), ...this._totals };
	}

	/**
	 * Gives a flow a signal about a case subject.
	 *
	 * @param flow The flow.
	 * @param signal The signal.
	 */
	private _give(flow: DetectionFlow, signal: StoredForSimulation): void {
		const key = keyOf(flow, caseSubjectFor(flow, signal));
		const list = this._waiting.get(key);

		if (list) list.push(signal);
		else this._waiting.set(key, [signal]);
	}

	/**
	 * Gets the signals a flow has used.
	 *
	 * @param flowId The flow.
	 * @returns Its used signals.
	 */
	private _usedBy(flowId: string): Set<number> {
		const used = this._used.get(flowId) ?? new Set<number>();

		this._used.set(flowId, used);

		return used;
	}

	/**
	 * Weighs a stored signal as the server's settings count its kind.
	 *
	 * @param signal The signal.
	 * @returns The candidate, or null where its kind doesn't count.
	 */
	private _weigh(signal: StoredForSimulation): Candidate | null {
		const definition = this._data.kinds.get(signal.kind);

		if (!definition) return null;

		const resolved = resolveSignalKind(definition, this._data.config.signals[signal.kind]);

		if (!resolved.enabled) return null;

		return {
			id: signal.id,
			kind: signal.kind,
			source: signal.source,
			confidence: signal.confidence,
			fallback: signal.fallback,
			expiresAt: signal.expiresAt,
			isAnswer: signal.isAnswer,
			weight: weighSignal(signal, resolved),
			context: {
				memberId: signal.memberId,
				channelId: signal.channelId,
				observedAt: signal.observedAt,
				facts: signal.facts
			},
			about: signal
		};
	}

	/**
	 * Applies a flow to a case subject, as the bot does when signals arrive.
	 *
	 * @param flow The flow.
	 * @param subject The case subject.
	 * @param now The time.
	 * @param move The case moving in, if one is.
	 * @returns Whether a case changed or took the move, and what to evaluate next.
	 */
	private _evaluate(
		flow: DetectionFlow,
		subject: CaseSubject,
		now: Date,
		move?: Move
	): { accepted: boolean; next: Work[] } {
		const key = keyOf(flow, subject);
		const entry = this._open.get(key);
		const used = this._usedBy(flow.id);

		// Expiry runs nothing.
		if (entry) entry.signals = entry.signals.filter(signal => signal.expiresAt > now);

		// As the bot does, one evaluation reads the newest unused signals, up to its bound.
		const live = (this._waiting.get(key) ?? []).filter(
			signal => signal.expiresAt > now && !used.has(signal.id)
		);

		this._waiting.set(key, live);

		const unused = [
			...live.slice(-MAX_CANDIDATES).flatMap(signal => this._weigh(signal) ?? []),
			...(move?.signals ?? [])
		];
		const sorted = sortArrivals(flow, unused);
		const counted = [...sorted.counted];
		const next: Work[] = [];

		for (const signal of sorted.ignored) {
			used.add(signal.id);
			this._totals.ignored += 1;
		}

		for (const { candidate, flow: targetId } of sorted.routed) {
			const target = this._byId.get(targetId);

			if (!target || this._usedBy(targetId).has(candidate.id)) {
				counted.push(candidate);
				continue;
			}

			used.add(candidate.id);
			this._give(target, candidate.about);
			this._totals.routed += 1;
			next.push({ flow: target, subject: caseSubjectFor(target, candidate.about) });
		}

		const evaluation = evaluateSignals({
			flow,
			openCase: entry ? { ...entry.state, signals: entry.signals } : null,
			candidates: counted,
			queue: {
				openCount: this._open.size - (move ? 1 : 0),
				limit: this._data.openCaseLimit,
				hasOpenCaseOfFlow: [...this._open.values()].some(
					other => other.result.flowId === flow.id
				)
			},
			now,
			mustWait: move?.mustWait
		});

		if (evaluation.type === "refused") this._totals.refused += 1;
		if (evaluation.type !== "change") return { accepted: false, next };
		if (move && !evaluation.attach.some(signal => move.signals.some(m => m.id === signal.id)))
			return { accepted: false, next };

		if (evaluation.expiresOldest) this._expireOldest(flow.id);

		for (const signal of counted) used.add(signal.id);

		const saved = this._save({
			flow,
			subject,
			key,
			entry,
			change: evaluation,
			attached: counted,
			now,
			isUnread: sorted.isUnread
		});

		if (evaluation.route && evaluation.status === DetectionCaseStatus.Open)
			next.push(...this._route(saved, key, subject, now, evaluation.route));

		return { accepted: true, next };
	}

	/**
	 * Expires a flow's oldest open case to make room.
	 *
	 * @param flowId The flow.
	 */
	private _expireOldest(flowId: string): void {
		for (const [key, other] of this._open)
			if (other.result.flowId === flowId) {
				other.result = { ...other.result, status: "expired" };
				this._open.delete(key);
				return;
			}
	}

	/**
	 * Moves a case a level's step routed, or holds it where the target doesn't take it.
	 *
	 * @param saved The case.
	 * @param key Its place among the open cases.
	 * @param subject Its subject.
	 * @param now The time.
	 * @param targetId The flow it's routed to.
	 * @returns What to evaluate next.
	 */
	private _route(
		saved: OpenCase,
		key: string,
		subject: CaseSubject,
		now: Date,
		targetId: string
	): Work[] {
		const target = this._byId.get(targetId);
		const moving = target
			? saved.signals
					.filter(signal => !this._usedBy(target.id).has(signal.id))
					.flatMap(signal => {
						const found = this._stored.get(signal.id);

						return found ? (this._weigh(found) ?? []) : [];
					})
			: [];
		const moved =
			target && moving.length
				? this._evaluate(target, subject, now, {
						signals: moving,
						mustWait: saved.state.waitsForReview === true
					})
				: null;

		if (moved?.accepted) {
			saved.actions = saved.actions.filter(action => !action.isProposed);
			saved.result = { ...saved.result, status: "moved", actions: saved.actions };
			this._open.delete(key);

			return moved.next;
		}

		saved.state = { ...saved.state, heldLevel: saved.state.levelScore };

		return [];
	}

	/**
	 * Saves what an evaluation changed about a case.
	 *
	 * @param data The flow, the case, the change, its new signals, the time, and whether an
	 * arrival condition couldn't be read.
	 * @returns The case.
	 */
	private _save(data: {
		readonly flow: DetectionFlow;
		readonly subject: CaseSubject;
		readonly key: string;
		readonly entry: OpenCase | undefined;
		readonly change: CaseChange;
		readonly attached: readonly Candidate[];
		readonly now: Date;
		readonly isUnread: boolean;
	}): OpenCase {
		const { flow, change, entry } = data;
		const saved: OpenCase = entry ?? {
			result: {
				flowId: flow.id,
				flowName: flow.name,
				subject: data.subject,
				peakScore: 0,
				levelScore: 0,
				status: "waiting",
				isEscalated: false,
				isUnread: false,
				actions: [],
				openedAt: data.now
			},
			state: { peakScore: 0, alertedBand: 0, levelScore: 0, signals: [] },
			signals: [],
			actions: []
		};
		const { decision } = change;

		if (!entry) this._cases.push(saved);

		saved.signals = [...saved.signals, ...data.attached];
		saved.state = {
			peakScore: change.peakScore,
			alertedBand: change.alertedBand,
			levelScore: change.levelScore,
			heldLevel: change.heldLevel,
			waitsForReview: change.waitsForReview,
			isEscalated: saved.state.isEscalated === true || change.escalates,
			asked: [
				...(saved.state.asked ?? []),
				...(decision?.actions ?? []).flatMap(action =>
					action.type === DetectionActionType.AskJev
						? [String(action.params.signal)]
						: []
				)
			],
			signals: []
		};

		if (decision?.replacesProposals)
			saved.actions = saved.actions.filter(action => !action.isProposed);
		if (decision?.approvesProposals)
			saved.actions = saved.actions.map(action => ({ ...action, isProposed: false }));

		saved.actions.push(
			...(decision?.actions ?? []).map(action => ({
				type: action.type,
				params: action.params,
				isProposed: action.status === DetectionActionStatus.Proposed
			}))
		);
		saved.result = {
			...saved.result,
			peakScore: change.peakScore,
			levelScore: change.levelScore,
			isEscalated: saved.state.isEscalated === true,
			isUnread: saved.result.isUnread || data.isUnread || decision?.isUnread === true,
			actions: saved.actions
		};

		if (change.closes) {
			saved.result = { ...saved.result, status: decision?.isClosing ? "closed" : "acted" };
			this._open.delete(data.key);
		} else {
			this._open.set(data.key, saved);
		}

		return saved;
	}
}

/**
 * Names a flow's case subject, for grouping.
 *
 * @param flow The flow.
 * @param subject The subject.
 * @returns The key.
 */
function keyOf(flow: DetectionFlow, subject: CaseSubject): string {
	return `${flow.id}:${subject.type}:${subject.id}`;
}
