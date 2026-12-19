import { analyzeFlow, type SteppedFlow } from "./FlowAnalysis.js";
import { runFlowSteps } from "./FlowRun.js";
import type { WeightedSignal } from "./Scoring.js";
import { signalValues } from "./Variables.js";

/**
 * The signals a flow reads, sorted by what its arrival steps said of them.
 */
export interface SortedArrivals<Candidate> {
	/** The signals that count. */
	readonly counted: readonly Candidate[];

	/** The signals the flow ignores. */
	readonly ignored: readonly Candidate[];

	/** The signals its steps move to another flow. */
	readonly routed: readonly { readonly candidate: Candidate; readonly flow: string }[];

	/** Whether a condition couldn't be read for a signal that counts. */
	readonly isUnread: boolean;
}

/**
 * Runs a flow's arrival steps over each signal, which counts it or ignores it. One whose
 * conditions can't be read counts, unless what could be read already ignores it.
 *
 * @param flow The flow.
 * @param candidates The signals it hasn't used.
 * @returns Those that count and those it ignores.
 */
export function sortArrivals<Candidate extends WeightedSignal>(
	flow: SteppedFlow,
	candidates: readonly Candidate[]
): SortedArrivals<Candidate> {
	const steps = analyzeFlow(flow).arrival;

	if (!steps.length) return { counted: candidates, ignored: [], routed: [], isUnread: false };

	const counted: Candidate[] = [];
	const ignored: Candidate[] = [];
	const routed: { candidate: Candidate; flow: string }[] = [];
	let isUnread = false;

	for (const candidate of candidates) {
		const outcome = runFlowSteps(steps, signalValues(candidate));

		if (outcome.isIgnored) {
			ignored.push(candidate);
		} else if (outcome.route) {
			routed.push({ candidate, flow: outcome.route });
		} else {
			counted.push(candidate);
			isUnread ||= outcome.unread.length > 0;
		}
	}

	return { counted, ignored, routed, isUnread };
}
