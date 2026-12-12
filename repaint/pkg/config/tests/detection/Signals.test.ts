import { describe, expect, test } from "bun:test";
import { DetectionGapReason, DetectionSubjectType, SignalSource } from "@repaint/database";

import {
	COMPLETE_COVERAGE,
	MAX_SIGNAL_LIFETIME_MS,
	checkOutcome,
	coverageOf,
	describeCoverage,
	mergeCoverage,
	producerName,
	resolveSignalKind,
	validateSignal,
	type SignalInput,
	type SignalProducer,
	type SignalValidation
} from "../../src/detection/index.js";
import {
	CHANNEL_ID,
	GUILD_ID,
	HOUR,
	MEMBER_ID,
	MESSAGE_ID,
	NOW,
	REGISTRY,
	STRONG_KIND
} from "./Fixtures.js";

const input: SignalInput = {
	kind: STRONG_KIND.kind,
	subject: { type: DetectionSubjectType.Member, id: MEMBER_ID },
	confidence: 0.9
};

function validate(
	overrides: Partial<SignalInput> = {},
	producer: SignalProducer = { source: SignalSource.Content }
): SignalValidation {
	const merged = { ...input, ...overrides };
	const definition = REGISTRY.get(merged.kind);

	return validateSignal({
		guildId: GUILD_ID,
		producer,
		input: merged,
		definition,
		resolved: definition ? resolveSignalKind(definition, undefined) : null,
		now: NOW
	});
}

function accepted(validation: SignalValidation) {
	if (!validation.ok) throw new Error(validation.reason);

	return validation.signal;
}

describe("signal validation", () => {
	test("applies the kind's defaults", () => {
		const signal = accepted(validate());

		expect(signal.memberId).toBe(MEMBER_ID);
		expect(signal.observedAt).toEqual(NOW);
		expect(signal.expiresAt).toEqual(new Date(NOW.getTime() + 24 * HOUR));
		expect(signal.fallback).toBe(false);
	});

	test("rejects an unknown kind", () => {
		expect(validate({ kind: "test.content.unknown" }).ok).toBe(false);
	});

	test("rejects a kind from a source that can't send it", () => {
		expect(validate({}, { source: SignalSource.Risk }).ok).toBe(false);
		expect(validate({}, { source: SignalSource.Plugin, appId: "app" }).ok).toBe(false);
	});

	test("rejects a signal about another server", () => {
		const other = { type: DetectionSubjectType.Server, id: "100000000000000002" };

		expect(validate({ subject: other }).ok).toBe(false);
		expect(validate({ subject: { ...other, id: GUILD_ID } }).ok).toBe(true);
	});

	test("needs a message's author and channel", () => {
		const subject = { type: DetectionSubjectType.Message, id: MESSAGE_ID };

		expect(validate({ subject }).ok).toBe(false);
		expect(validate({ subject, memberId: MEMBER_ID }).ok).toBe(false);
		expect(validate({ subject, memberId: MEMBER_ID, channelId: CHANNEL_ID }).ok).toBe(true);
	});

	test("rejects confidence outside 0 to 1", () => {
		expect(validate({ confidence: 1.1 }).ok).toBe(false);
		expect(validate({ confidence: Number.NaN }).ok).toBe(false);
	});

	test("rejects evidence and content that don't match the kind", () => {
		expect(validate({ evidence: { note: 5 } }).ok).toBe(false);
		expect(validate({ content: { text: 5 } }).ok).toBe(false);
	});

	test("drops evidence fields the kind doesn't name", () => {
		const signal = accepted(validate({ evidence: { note: "a", raw_data: "secret" } }));

		expect(signal.evidence).toEqual({ note: "a" });
	});

	test("rejects oversized content", () => {
		expect(validate({ content: { text: "a".repeat(40_000) } }).ok).toBe(false);
	});

	test("caps how long a producer can make a signal count", () => {
		const signal = accepted(validate({ expiresAt: new Date("2030-01-01T00:00:00Z") }));

		expect(signal.expiresAt.getTime()).toBe(NOW.getTime() + MAX_SIGNAL_LIFETIME_MS);
	});

	test("rejects a signal from the future", () => {
		expect(validate({ observedAt: new Date(NOW.getTime() + HOUR) }).ok).toBe(false);
	});

	test("names a plugin producer by its app", () => {
		expect(producerName({ source: SignalSource.Plugin, appId: "42" })).toBe("plugin:42");
		expect(producerName({ source: SignalSource.Content })).toBe("content");
	});
});

describe("coverage", () => {
	const media = { input: "message_media", reason: DetectionGapReason.Timeout };

	test("never reads a check with gaps as clean", () => {
		expect(checkOutcome(0, coverageOf([media]))).toBe("incomplete");
		expect(checkOutcome(0, COMPLETE_COVERAGE)).toBe("clean");
		expect(checkOutcome(1, coverageOf([media]))).toBe("flagged");
	});

	test("stays partial when merged with complete checks", () => {
		const merged = mergeCoverage([COMPLETE_COVERAGE, coverageOf([media, media])]);

		expect(merged).toEqual({ type: "partial", gaps: [media] });
	});

	test("says what was not checked", () => {
		expect(describeCoverage(coverageOf([media]))).toBe(
			"Not checked: message media (timed out)"
		);
		expect(describeCoverage(COMPLETE_COVERAGE)).toBeNull();
	});
});
