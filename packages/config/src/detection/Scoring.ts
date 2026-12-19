import { DetectionSubjectType, type SignalSource } from "@repaint/database";

import type { ResolvedSignalKind } from "./Kinds.js";
import type { DetectionFlow } from "./Settings.js";
import type { DetectionSubject } from "./Signals.js";
import { MODERATOR_FLAG_KIND } from "./ReportKinds.js";
import type { SignalContext } from "./Variables.js";

/**
 * A signal with the weight it counts for.
 */
export interface WeightedSignal {
	/** Its ID. */
	readonly id: number;

	/** Its namespaced kind. */
	readonly kind: string;

	/** Where it came from. */
	readonly source: SignalSource;

	/** The producer's confidence, from 0 to 1. */
	readonly confidence: number;

	/** Whether a fallback model produced it. */
	readonly fallback: boolean;

	/** When it stops counting. */
	readonly expiresAt: Date;

	/** Whether it answers a question a flow asked Jev, which asks nothing more. */
	readonly isAnswer?: boolean;

	/** What it adds to a score. Zero when it's stored but doesn't count. */
	readonly weight: number;

	/** What conditions can read about it, where it was kept. */
	readonly context?: SignalContext;
}

/**
 * What a set of signals adds up to for one flow.
 */
export interface Score {
	/** The sum of the live signals' weights. */
	readonly score: number;

	/** How many different kinds count. */
	readonly kinds: number;

	/** Whether one signal is strong enough to open a case, however few kinds count. */
	readonly isStrong: boolean;

	/** Whether the signals may open a case. */
	readonly meetsOpenRule: boolean;

	/** When the next counting signal expires, or null when none will. */
	readonly nextExpiryAt: Date | null;
}

/**
 * A case's subject, and the member it concerns.
 */
export interface CaseSubject extends DetectionSubject {
	/** The member the case is about, or whose message it's about. */
	readonly memberId: string | null;
}

/**
 * Decides what one signal counts for. Confidence is only a cutoff: it never scales the weight.
 *
 * @param signal The signal's confidence.
 * @param kind How the signal's kind counts in the server.
 * @returns The weight, or zero when the signal doesn't count.
 */
export function weighSignal(
	signal: { readonly confidence: number },
	kind: ResolvedSignalKind
): number {
	return kind.enabled && signal.confidence >= kind.minConfidence ? kind.weight : 0;
}

/**
 * Adds up the live signals and applies the opening rule: the score reaches the threshold, and
 * either one signal is strong or enough different kinds count.
 *
 * @param signals The signals, live or expired.
 * @param flow The flow's threshold, strong weight, and how many kinds are enough.
 * @param now The current time.
 * @returns The score.
 */
export function scoreSignals(
	signals: readonly WeightedSignal[],
	flow: Pick<DetectionFlow, "threshold" | "strong_weight" | "min_kinds">,
	now: Date
): Score {
	const counting = signals.filter(signal => signal.weight > 0 && signal.expiresAt > now);
	const score = counting.reduce((total, signal) => total + signal.weight, 0);
	const kinds = new Set(counting.map(signal => signal.kind)).size;
	const isStrong = counting.some(signal => signal.weight >= flow.strong_weight);
	const expiries = counting.map(signal => signal.expiresAt.getTime());

	return {
		score,
		kinds,
		isStrong,
		meetsOpenRule: score >= flow.threshold && (isStrong || kinds >= flow.min_kinds),
		nextExpiryAt: expiries.length ? new Date(Math.min(...expiries)) : null
	};
}

/**
 * Checks whether a flow receives a signal.
 *
 * @param flow The flow's sources and kinds.
 * @param signal The signal's source and kind.
 * @returns Whether its source or its kind is listed.
 */
export function flowListensTo(
	flow: Pick<DetectionFlow, "listens">,
	signal: { readonly source: SignalSource; readonly kind: string }
): boolean {
	// A moderator's flag reaches only the flow they chose, which is told of it directly.
	if (signal.kind === MODERATOR_FLAG_KIND.kind) return false;

	return (
		flow.listens.sources.includes(signal.source) || flow.listens.kinds.includes(signal.kind)
	);
}

/**
 * Decides which case a signal belongs to in a flow. By default a message's signals gather in a case
 * about its author, and a flow can keep one case per message instead. Channel and server signals
 * always stay about the channel or server.
 *
 * @param flow The flow's case subject setting.
 * @param signal The signal's subject and member.
 * @returns The case's subject.
 */
export function caseSubjectFor(
	flow: Pick<DetectionFlow, "case_subject">,
	signal: { readonly subject: DetectionSubject; readonly memberId: string | null }
): CaseSubject {
	const { subject, memberId } = signal;
	const isMessage = subject.type === DetectionSubjectType.Message;
	const isMember = subject.type === DetectionSubjectType.Member;

	if (isMessage && flow.case_subject === "member" && memberId)
		return { type: DetectionSubjectType.Member, id: memberId, memberId };

	return {
		type: subject.type,
		id: subject.id,
		memberId: isMember || isMessage ? memberId : null
	};
}
