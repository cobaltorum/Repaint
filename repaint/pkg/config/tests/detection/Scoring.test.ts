import { describe, expect, test } from "bun:test";
import { DetectionSubjectType, SignalSource } from "@repaint/database";

import {
	alertBand,
	caseSubjectFor,
	flowListensTo,
	resolveSignalKind,
	scoreSignals,
	weighSignal
} from "../../src/detection/index.js";
import {
	CHANNEL_ID,
	GUILD_ID,
	HOUR,
	MEMBER_ID,
	MESSAGE_ID,
	NOW,
	STRONG_KIND,
	WEAK_KIND,
	flow,
	signal
} from "./Fixtures.js";

const rules = flow();
const weak = (kind = WEAK_KIND.kind, weight = 40) => signal({ kind, weight });

describe("scoring", () => {
	test("adds the weights of live signals", () => {
		const scored = scoreSignals([weak(), weak("test.content.other", 70)], rules, NOW);

		expect(scored.score).toBe(110);
		expect(scored.kinds).toBe(2);
	});

	test("stops counting a signal once it expires", () => {
		const expired = signal({ expiresAt: NOW });

		expect(scoreSignals([expired, weak()], rules, NOW).score).toBe(40);
	});

	test("never opens on one weak signal, even over the threshold", () => {
		const low = flow({ threshold: 40 });

		expect(scoreSignals([weak()], low, NOW).meetsOpenRule).toBe(false);
	});

	test("does not open on one weak kind repeated", () => {
		const scored = scoreSignals([weak(), weak(), weak()], rules, NOW);

		expect(scored.score).toBe(120);
		expect(scored.meetsOpenRule).toBe(false);
	});

	test("opens on one weak signal when the flow needs only one kind", () => {
		const single = flow({ threshold: 40, min_kinds: 1 });

		expect(scoreSignals([weak()], single, NOW).meetsOpenRule).toBe(true);
		expect(scoreSignals([weak()], flow({ min_kinds: 1 }), NOW).meetsOpenRule).toBe(false);
	});

	test("can ask for more kinds than two", () => {
		const three = flow({ min_kinds: 3 });
		const two = [weak(), weak(), weak("test.content.other")];

		expect(scoreSignals(two, three, NOW).meetsOpenRule).toBe(false);
		expect(scoreSignals([...two, weak("test.content.third")], three, NOW).meetsOpenRule).toBe(
			true
		);
	});

	test("opens on two different kinds past the threshold", () => {
		const scored = scoreSignals([weak(), weak(), weak("test.content.other")], rules, NOW);

		expect(scored.meetsOpenRule).toBe(true);
	});

	test("opens on one strong signal past the threshold", () => {
		expect(scoreSignals([signal()], rules, NOW).meetsOpenRule).toBe(true);
	});

	test("treats the strong weight itself as strong", () => {
		const scored = scoreSignals([weak("a.b", 60), weak("a.b", 40)], rules, NOW);

		expect(scored.isStrong).toBe(true);
		expect(scored.meetsOpenRule).toBe(true);
	});

	test("does not open below the threshold", () => {
		expect(scoreSignals([signal({ weight: 99 })], rules, NOW).meetsOpenRule).toBe(false);
	});

	test("reports when the next counting signal expires", () => {
		const soon = new Date(NOW.getTime() + HOUR);
		const sooner = new Date(NOW.getTime() + 1_000);
		const scored = scoreSignals(
			[signal({ expiresAt: soon }), signal({ weight: 0, expiresAt: sooner })],
			rules,
			NOW
		);

		expect(scored.nextExpiryAt).toEqual(soon);
	});

	test("does not count a signal with no weight as a kind", () => {
		const scored = scoreSignals([weak(), weak(), weak(), weak("a.other", 0)], rules, NOW);

		expect(scored.kinds).toBe(1);
	});
});

describe("weights", () => {
	test("uses confidence as a cutoff, not a multiplier", () => {
		const kind = resolveSignalKind(STRONG_KIND, undefined);

		expect(weighSignal({ confidence: 0.3 }, kind)).toBe(100);
		expect(weighSignal({ confidence: 1 }, kind)).toBe(100);
		expect(weighSignal({ confidence: 0.29 }, kind)).toBe(0);
	});

	test("takes the server's settings over the kind's defaults", () => {
		const kind = resolveSignalKind(STRONG_KIND, {
			enabled: true,
			weight: 5,
			min_confidence: 0.8,
			expires_after: "2h"
		});

		expect(kind).toEqual({
			enabled: true,
			weight: 5,
			minConfidence: 0.8,
			expiresAfterMs: 2 * HOUR
		});
	});

	test("counts nothing for a disabled kind", () => {
		const kind = resolveSignalKind(STRONG_KIND, {
			enabled: false,
			weight: null,
			min_confidence: null,
			expires_after: null
		});

		expect(weighSignal({ confidence: 1 }, kind)).toBe(0);
	});
});

describe("alert bands", () => {
	test.each([
		[99, 0],
		[100, 1],
		[149, 1],
		[150, 2],
		[200, 3]
	])("puts a score of %i in band %i", (score, band) => {
		expect(alertBand(score, rules)).toBe(band);
	});
});

describe("flow matching", () => {
	test("receives every signal of a listed source, plus listed kinds", () => {
		const risk = flow({
			listens: { sources: [SignalSource.Risk], kinds: [WEAK_KIND.kind] }
		});

		expect(flowListensTo(risk, { source: SignalSource.Risk, kind: "a.b" })).toBe(true);
		expect(flowListensTo(risk, { source: SignalSource.Content, kind: WEAK_KIND.kind })).toBe(
			true
		);
		expect(flowListensTo(risk, { source: SignalSource.Content, kind: "a.b" })).toBe(false);
	});
});

describe("case subjects", () => {
	const message = {
		subject: { type: DetectionSubjectType.Message, id: MESSAGE_ID },
		memberId: MEMBER_ID
	};

	test("gathers a message's signals under its author by default", () => {
		expect(caseSubjectFor(flow(), message)).toEqual({
			type: DetectionSubjectType.Member,
			id: MEMBER_ID,
			memberId: MEMBER_ID
		});
	});

	test("keeps one case per message when the flow asks", () => {
		expect(caseSubjectFor(flow({ case_subject: "signal" }), message)).toEqual({
			type: DetectionSubjectType.Message,
			id: MESSAGE_ID,
			memberId: MEMBER_ID
		});
	});

	test.each([
		[DetectionSubjectType.Channel, CHANNEL_ID],
		[DetectionSubjectType.Server, GUILD_ID]
	])("keeps %s signals about their own subject", (type, id) => {
		expect(caseSubjectFor(flow(), { subject: { type, id }, memberId: MEMBER_ID })).toEqual({
			type,
			id,
			memberId: null
		});
	});
});
