import { describe, expect, test } from "bun:test";
import {
	DetectionActionStatus,
	DetectionActionType,
	DetectionCaseStatus,
	DetectionCloseReason
} from "@repaint/database";

import {
	canActAutomatically,
	evaluateSignals,
	isReversible,
	isReviewable,
	type CaseChange,
	type DetectionFlow,
	type Evaluation,
	type OpenCaseState,
	type QueueState,
	type WeightedSignal
} from "../../src/detection/index.js";
import { NOW, OPEN_QUEUE, flow, signal } from "./Fixtures.js";

const Actions = [
	{ type: "DeleteContent" },
	{ type: "Infraction", action: "Mute", duration: "1h" },
	{ type: "Notify" },
	{ type: "Log" }
];

const autonomous = flow({ levels: [{ min_score: 100, review: "automatic", steps: Actions }] });
const reviewed = flow({ levels: [{ min_score: 100, review: "manual", steps: Actions }] });
const mixed = flow({
	levels: [
		{ min_score: 100, review: "manual", steps: [{ type: "Notify" }] },
		{ min_score: 200, review: "automatic", steps: Actions }
	]
});

const FullQueue: QueueState = { openCount: 10, limit: 10, hasOpenCaseOfFlow: true };

function evaluate(
	rules: DetectionFlow,
	candidates: WeightedSignal[],
	openCase: OpenCaseState | null = null,
	queue: QueueState = OPEN_QUEUE
): Evaluation {
	return evaluateSignals({ flow: rules, openCase, candidates, queue, now: NOW });
}

function change(evaluation: Evaluation): CaseChange {
	if (evaluation.type !== "change")
		throw new Error(`Expected a change, got ${evaluation.type}.`);

	return evaluation;
}

/** The state a change leaves an open case in. */
function stateAfter(result: CaseChange, previous: OpenCaseState | null = null): OpenCaseState {
	return {
		peakScore: result.peakScore,
		alertedBand: result.alertedBand,
		levelScore: result.levelScore,
		signals: [...(previous?.signals ?? []), ...result.attach]
	};
}

function statuses(result: CaseChange): Record<string, string> {
	return Object.fromEntries(
		(result.decision?.actions ?? []).map(action => [action.type, action.status])
	);
}

const AllPending = {
	DeleteContent: DetectionActionStatus.Pending,
	Infraction: DetectionActionStatus.Pending,
	Notify: DetectionActionStatus.Pending,
	Log: DetectionActionStatus.Pending
};

const Held = {
	DeleteContent: DetectionActionStatus.Proposed,
	Infraction: DetectionActionStatus.Proposed,
	Notify: DetectionActionStatus.Pending,
	Log: DetectionActionStatus.Pending
};

describe("opening", () => {
	test("changes nothing until the opening rule is met", () => {
		expect(evaluate(reviewed, [signal({ weight: 40 })]).type).toBe("none");
	});

	test("changes nothing without new signals", () => {
		expect(evaluate(reviewed, []).type).toBe("none");
	});

	test("opens and alerts the first band", () => {
		const result = change(evaluate(reviewed, [signal()]));

		expect(result.opens).toBe(true);
		expect(result.status).toBe(DetectionCaseStatus.Open);
		expect(result.alertsBand).toBe(1);
	});
});

describe("review policies", () => {
	test("fully autonomous: acts and closes without waiting", () => {
		const result = change(evaluate(autonomous, [signal()]));

		expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
		expect(result.closes).toBe(DetectionCloseReason.FlowPolicy);
		expect(statuses(result)).toEqual(AllPending);
	});

	test("fully reviewed: proposes enforcement and only alerts", () => {
		const result = change(evaluate(reviewed, [signal()]));

		expect(result.status).toBe(DetectionCaseStatus.Open);
		expect(result.decision?.mode).toBe("review");
		expect(statuses(result)).toEqual(Held);
	});

	test("waits for review when no level covers the score", () => {
		const result = change(evaluate(flow(), [signal()]));

		expect(result.status).toBe(DetectionCaseStatus.Open);
		expect(result.decision).toBeNull();
	});

	test("mixed: waits at the low level, then acts at the high one", () => {
		const first = change(evaluate(mixed, [signal()]));
		const second = change(evaluate(mixed, [signal()], stateAfter(first)));

		expect(first.status).toBe(DetectionCaseStatus.Open);
		expect(second.status).toBe(DetectionCaseStatus.AutoResolved);
		expect(second.decision?.replacesProposals).toBe(true);
		expect(statuses(second)).toEqual(AllPending);
	});

	test("decides a level once", () => {
		const first = change(evaluate(reviewed, [signal()]));
		const second = change(evaluate(reviewed, [signal()], stateAfter(first)));

		expect(second.decision).toBeNull();
	});

	test("does not act on a lower automatic level after the score dropped", () => {
		const rules = flow({
			levels: [
				{ min_score: 100, review: "automatic", steps: Actions },
				{ min_score: 200, review: "manual", steps: Actions }
			]
		});
		// A case that reached the manual level, whose signals have since expired.
		const openCase = { peakScore: 200, alertedBand: 3, levelScore: 200, signals: [] };
		const result = change(evaluate(rules, [signal()], openCase));

		expect(result.status).toBe(DetectionCaseStatus.Open);
		expect(result.decision).toBeNull();
	});
});

describe("safety settings", () => {
	test("holds an automatic level when confidence is too low to act", () => {
		const result = change(evaluate(autonomous, [signal({ confidence: 0.49 })]));

		expect(result.status).toBe(DetectionCaseStatus.Open);
		expect(result.decision?.mode).toBe("held");
		expect(statuses(result)).toEqual(Held);
	});

	test("accepts the minimum confidence itself", () => {
		const result = change(evaluate(autonomous, [signal({ confidence: 0.5 })]));

		expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
	});

	test("holds fallback results unless the flow allows them", () => {
		const fallback = signal({ fallback: true });
		const allowing = flow({
			safety: { act_on_fallback: true },
			levels: autonomous.levels
		});

		expect(change(evaluate(autonomous, [fallback])).decision?.mode).toBe("held");
		expect(change(evaluate(allowing, [fallback])).decision?.mode).toBe("automatic");
	});

	test("needs the confident signals to reach the level on their own", () => {
		const rules = flow({ levels: [{ min_score: 200, review: "automatic" }] });
		const unsure = signal({ confidence: 0.4 });

		expect(canActAutomatically(rules, { min_score: 200 }, [signal(), unsure], NOW)).toBe(
			false
		);
		expect(canActAutomatically(rules, { min_score: 200 }, [signal(), signal()], NOW)).toBe(
			true
		);
	});

	test("runs the held proposals once confident signals qualify", () => {
		const first = change(evaluate(autonomous, [signal({ confidence: 0.4 })]));
		const second = change(evaluate(autonomous, [signal()], stateAfter(first)));

		expect(second.status).toBe(DetectionCaseStatus.AutoResolved);
		expect(second.decision).toMatchObject({
			mode: "automatic",
			approvesProposals: true,
			replacesProposals: false,
			actions: []
		});
	});

	test("treats every source the same", () => {
		const result = change(evaluate(autonomous, [signal({ source: "Plugin" })]));

		expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
	});
});

describe("alerts", () => {
	test("alerts again only for a new highest band", () => {
		const first = change(evaluate(reviewed, [signal()]));
		const same = change(evaluate(reviewed, [signal({ weight: 10 })], stateAfter(first)));
		const higher = change(evaluate(reviewed, [signal()], stateAfter(first)));

		expect(same.alertsBand).toBeNull();
		expect(higher.alertsBand).toBe(3);
	});

	test("does not alert when a score drops and recovers", () => {
		const openCase = { peakScore: 160, alertedBand: 2, levelScore: 100, signals: [] };
		const result = change(evaluate(reviewed, [signal({ weight: 150 })], openCase));

		expect(result.band).toBe(2);
		expect(result.alertsBand).toBeNull();
		expect(result.peakScore).toBe(160);
	});
});

describe("overflow rules at the limit", () => {
	const at = (overflow: string, rules = reviewed) => flow({ overflow, levels: rules.levels });

	test("refuse: opens nothing", () => {
		expect(evaluate(at("refuse"), [signal()], null, FullQueue).type).toBe("refused");
	});

	test("expire oldest: opens after expiring the flow's oldest case", () => {
		const result = change(evaluate(at("expire_oldest"), [signal()], null, FullQueue));

		expect(result.expiresOldest).toBe(true);
		expect(result.isQueueFull).toBe(true);
		expect(result.status).toBe(DetectionCaseStatus.Open);
	});

	test("expire oldest: refuses when the flow has no case to expire", () => {
		const queue = { ...FullQueue, hasOpenCaseOfFlow: false };

		expect(evaluate(at("expire_oldest"), [signal()], null, queue).type).toBe("refused");
	});

	test("close automatically: runs the reached level without review", () => {
		const result = change(evaluate(at("close_automatically"), [signal()], null, FullQueue));

		expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
		expect(result.closes).toBe(DetectionCloseReason.OverflowClosed);
		expect(statuses(result)).toEqual(AllPending);
	});

	test("close automatically: only notifies and logs when safety fails", () => {
		const unsure = signal({ confidence: 0.4 });
		const result = change(evaluate(at("close_automatically"), [unsure], null, FullQueue));

		expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
		expect((result.decision?.actions ?? []).map(action => action.type)).toEqual([
			DetectionActionType.Notify,
			DetectionActionType.Log
		]);
	});

	test("never applies to a case the flow closes by itself", () => {
		const result = change(evaluate(autonomous, [signal()], null, FullQueue));

		expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
		expect(result.closes).toBe(DetectionCloseReason.FlowPolicy);
		expect(result.isQueueFull).toBe(false);
	});

	test("still attaches signals to a case that is already open", () => {
		const openCase = stateAfter(change(evaluate(reviewed, [signal()])));
		const result = change(evaluate(reviewed, [signal()], openCase, FullQueue));

		expect(result.opens).toBe(false);
		expect(result.isQueueFull).toBe(false);
		expect(result.attach).toHaveLength(1);
	});
});

describe("reviews", () => {
	test("accepts verdicts on open and automatically closed cases only", () => {
		expect(Object.values(DetectionCaseStatus).filter(isReviewable)).toEqual([
			DetectionCaseStatus.Open,
			DetectionCaseStatus.AutoResolved
		]);
	});

	test.each([
		["Warn", true],
		["Mute", true],
		["Ban", true],
		["Kick", false]
	])("undoes a %s: %p", (action, expected) => {
		expect(isReversible({ type: "Infraction", params: { action } })).toBe(expected);
	});

	test("can't undo a deleted message", () => {
		expect(isReversible({ type: "DeleteContent", params: {} })).toBe(false);
	});
});
