import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { z } from "zod";

import {
	DetectionFlowSchema,
	createSignalKindRegistry,
	type DetectionFlow,
	type SignalKindDefinition,
	type WeightedSignal
} from "../../src/detection/index.js";

export const NOW = new Date("2026-11-29T12:00:00.000Z");
export const HOUR = 3_600_000;

export const GUILD_ID = "100000000000000001";
export const MEMBER_ID = "200000000000000001";
export const MESSAGE_ID = "300000000000000001";
export const CHANNEL_ID = "400000000000000001";

/**
 * Builds one of the test producer's kinds.
 */
function testKind(
	kind: string,
	weight: number,
	source: SignalKindDefinition["source"] = SignalSource.Content
): SignalKindDefinition {
	return {
		kind,
		source,
		label: kind,
		subjects: [
			DetectionSubjectType.Member,
			DetectionSubjectType.Message,
			DetectionSubjectType.Channel,
			DetectionSubjectType.Server
		],
		weight,
		minConfidence: 0.3,
		expiresAfterMs: 24 * HOUR,
		evidence: z.object({ note: z.string().optional() }),
		content: z.object({ text: z.string() })
	};
}

export const WEAK_KIND = testKind("test.content.weak", 40);
export const OTHER_WEAK_KIND = testKind("test.content.other", 40);
export const STRONG_KIND = testKind("test.content.strong", 100);
export const RISK_KIND = testKind("test.risk.pattern", 40, SignalSource.Risk);

export const REGISTRY = createSignalKindRegistry([
	WEAK_KIND,
	OTHER_WEAK_KIND,
	STRONG_KIND,
	RISK_KIND
]);

/**
 * Builds a flow from the settings a test cares about.
 */
export function flow(overrides: Record<string, unknown> = {}): DetectionFlow {
	return DetectionFlowSchema.parse({
		id: "test",
		name: "Test flow",
		listens: { sources: [SignalSource.Content, SignalSource.Risk] },
		...overrides
	});
}

let nextId = 0;

/**
 * Builds a weighted signal that counts 100 unless a test says otherwise.
 */
export function signal(overrides: Partial<WeightedSignal> = {}): WeightedSignal {
	nextId += 1;

	return {
		id: String(nextId),
		kind: STRONG_KIND.kind,
		source: SignalSource.Content,
		confidence: 0.9,
		fallback: false,
		expiresAt: new Date(NOW.getTime() + 24 * HOUR),
		weight: 100,
		...overrides
	};
}

/** A queue with room. */
export const OPEN_QUEUE = { openCount: 0, limit: 10, hasOpenCaseOfFlow: false };
