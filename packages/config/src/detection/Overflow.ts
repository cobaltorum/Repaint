import type { DetectionOverflowRule } from "./Settings.js";

/**
 * What to do with a new case that would wait for review.
 */
export type OverflowDecision = "admit" | "refuse" | "expire_oldest" | "close_automatically";

/**
 * How full a server's queue is, from one flow's point of view.
 */
export interface QueueState {
	/** The server's open cases, across all flows. */
	readonly openCount: number;

	/** The tier's open case limit. */
	readonly limit: number;

	/** Whether this flow has an open case it could expire. */
	readonly hasOpenCaseOfFlow: boolean;
}

/**
 * Applies a flow's overflow rule. Only cases that would wait for review need this: a case a flow
 * closes by itself never takes a place in the queue.
 *
 * @param rule The flow's overflow rule.
 * @param queue The server's queue.
 * @returns What to do with the new case.
 */
export function decideOverflow(rule: DetectionOverflowRule, queue: QueueState): OverflowDecision {
	if (queue.openCount < queue.limit) return "admit";
	if (rule === "close_automatically") return "close_automatically";
	// Expiring one case for each new one never grows a queue that a downgrade left over its limit.
	if (rule === "expire_oldest" && queue.hasOpenCaseOfFlow) return "expire_oldest";

	return "refuse";
}
