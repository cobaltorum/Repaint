import { describe, expect, test } from "bun:test";

import {
	AdaptiveGate,
	type DiscardReason,
	RiskQueue,
	TokenBucket
} from "@lib/detection/content/Scheduling.js";

interface Entry {
	readonly id: string;
	readonly risk: number;
	readonly enqueuedAt: number;
}

function entry(id: string, risk: number, enqueuedAt = 0): Entry {
	return { id, risk, enqueuedAt };
}

/** A queue that records every entry it discards, and why. */
function queue(capacity: number) {
	const discarded: string[] = [];
	const risk = new RiskQueue<Entry>(capacity, (dropped: Entry, reason: DiscardReason) =>
		discarded.push(`${dropped.id}:${reason}`)
	);

	return { risk, discarded };
}

describe("RiskQueue", () => {
	test("returns the riskiest entry first, then the oldest", () => {
		const { risk } = queue(10);

		risk.push(entry("low", 0.2, 1));
		risk.push(entry("high-new", 0.9, 5));
		risk.push(entry("high-old", 0.9, 2));
		risk.push(entry("mid", 0.5, 3));

		const order = Array.from({ length: 4 }, () => risk.pop(10, 1_000)?.id);
		expect(order).toEqual(["high-old", "high-new", "mid", "low"]);
		expect(risk.pop(10, 1_000)).toBeNull();
	});

	test("discards entries that waited longer than allowed", () => {
		const { risk, discarded } = queue(10);

		risk.push(entry("stale", 0.9, 0));
		risk.push(entry("fresh", 0.1, 900));

		expect(risk.pop(1_000, 500)?.id).toBe("fresh");
		expect(risk.size).toBe(0);
		expect(discarded).toEqual(["stale:expired"]);
	});

	test("reports every discarded entry and why", () => {
		const { risk, discarded } = queue(1);

		risk.push(entry("old", 0.5, 0));
		risk.push(entry("rejected", 0.1, 10));
		risk.prune(1_000, 100);

		expect(discarded).toEqual(["rejected:overflow", "old:expired"]);
	});

	test("drops the least risky entry when full", () => {
		const { risk, discarded } = queue(2);

		risk.push(entry("a", 0.5));
		risk.push(entry("b", 0.3));
		risk.push(entry("c", 0.8));
		risk.push(entry("d", 0.1));

		expect(discarded).toEqual(["b:overflow", "d:overflow"]);
		expect(risk.size).toBe(2);
		expect(risk.oldestEnqueuedAt()).toBe(0);
	});

	test("peeks without removing", () => {
		const { risk } = queue(2);

		risk.push(entry("only", 0.4));

		expect(risk.peek(0, 1_000)?.id).toBe("only");
		expect(risk.size).toBe(1);
	});
});

describe("TokenBucket", () => {
	test("starts full and refills continuously", () => {
		const bucket = new TokenBucket(60, 0);

		for (let index = 0; index < 60; index += 1) expect(bucket.take(0)).toBe(true);

		expect(bucket.take(0)).toBe(false);
		expect(bucket.msUntilToken(0)).toBe(1_000);
		expect(bucket.take(1_000)).toBe(true);
	});

	test("never exceeds its capacity", () => {
		const bucket = new TokenBucket(10, 0);

		// Ten minutes of refilling still leaves only ten tokens to take.
		for (let index = 0; index < 10; index += 1) expect(bucket.take(10 * 60_000)).toBe(true);

		expect(bucket.take(10 * 60_000)).toBe(false);
	});

	test("a refund returns a token, up to the capacity", () => {
		const bucket = new TokenBucket(1, 0);

		expect(bucket.take(0)).toBe(true);
		bucket.refund();
		bucket.refund();

		expect(bucket.take(0)).toBe(true);
		expect(bucket.take(0)).toBe(false);
	});

	test("a lower rate trims the tokens on hand", () => {
		const bucket = new TokenBucket(60, 0);

		bucket.setRate(2, 0);

		expect(bucket.take(0)).toBe(true);
		expect(bucket.take(0)).toBe(true);
		expect(bucket.take(0)).toBe(false);
	});
});

describe("AdaptiveGate", () => {
	const thresholds = { depth: 5, wait: 1_000, cooldown: 10_000 };
	const calm = { queueDepth: 0, oldestWait: 0, rateLimited: false };

	test("turns on under pressure and off only after the cooldown", () => {
		const gate = new AdaptiveGate();

		expect(gate.update({ ...calm, queueDepth: 5 }, thresholds, 0)).toBe(true);
		expect(gate.reason).toBe("queue_depth");

		expect(gate.update(calm, thresholds, 9_999)).toBe(false);
		expect(gate.reason).toBe("queue_depth");

		expect(gate.update(calm, thresholds, 10_000)).toBe(true);
		expect(gate.reason).toBeNull();
	});

	test("reports rate limiting ahead of queue pressure", () => {
		const gate = new AdaptiveGate();

		gate.update({ queueDepth: 10, oldestWait: 5_000, rateLimited: true }, thresholds, 0);
		expect(gate.reason).toBe("rate_limited");
	});

	test("extends the cooldown while pressure continues", () => {
		const gate = new AdaptiveGate();

		gate.update({ ...calm, oldestWait: 1_000 }, thresholds, 0);
		gate.update({ ...calm, oldestWait: 1_000 }, thresholds, 8_000);
		gate.update(calm, thresholds, 12_000);

		expect(gate.reason).toBe("queue_wait");
	});
});
