import { describe, expect, test } from "bun:test";
import { image } from "@typesafe-ai/sdk";

import { estimateInputTokens, JevClient } from "@lib/detection/content/Classifiers.js";
import { budgetNotice, budgetResetsAt } from "@lib/detection/TokenBudget.js";

const FREE = 11_000_000;

describe("budgetNotice", () => {
	test("says nothing below 80%", () => {
		expect(budgetNotice(0, FREE)).toBeNull();
		expect(budgetNotice(8_799_999, FREE)).toBeNull();
	});

	test("warns at 80% and says used up at 100%", () => {
		expect(budgetNotice(8_800_000, FREE)).toBe(80);
		expect(budgetNotice(10_999_999, FREE)).toBe(80);
		expect(budgetNotice(11_000_000, FREE)).toBe(100);
		expect(budgetNotice(12_000_000, FREE)).toBe(100);
	});

	test("treats a plan with no budget as used up", () => {
		expect(budgetNotice(0, 0)).toBe(100);
	});
});

describe("budgetResetsAt", () => {
	test("resets at the start of the next UTC month", () => {
		expect(budgetResetsAt(new Date("2026-12-12T15:00:00Z"))).toBe(
			Date.UTC(2027, 0, 1) / 1_000
		);
		expect(budgetResetsAt(new Date("2026-02-28T23:59:59Z"))).toBe(
			Date.UTC(2026, 2, 1) / 1_000
		);
	});
});

describe("estimateInputTokens", () => {
	test("errs high, at a token per three characters", () => {
		const state = { target: { content: "x".repeat(3_000) } };
		const text = JSON.stringify({ state, questions: {} });

		expect(estimateInputTokens(state, {})).toBe(Math.ceil(text.length / 3));
	});

	test("counts each image, however it writes itself", () => {
		const frame = image(new Uint8Array([0xff, 0xd8, 0xff]));
		const withImages = estimateInputTokens({ target: { media: [frame, frame] } }, {});
		const without = estimateInputTokens({ target: { media: [null, null] } }, {});

		expect(withImages - without).toBe(3_000);
	});
});

/**
 * A Jev client whose requests get one reply, with the usage given.
 */
function jevReplying(usage: { input_tokens: number | null } | undefined): JevClient {
	const client = JevClient.create({
		apiKey: "test",
		baseURL: "https://jev.test",
		fetch: async () =>
			new Response(
				JSON.stringify({
					answers: { c0: { type: "score", score: 1, confidence: 0.9 } },
					model: "jev-test",
					...(usage ? { usage: { output_tokens: 0, ...usage } } : {})
				}),
				{ status: 200, headers: { "content-type": "application/json" } }
			)
	});

	if (!client) throw new Error("The client wasn't created.");

	return client;
}

const CHECKS = [{ id: "harassment", instructions: "Targeted insults." }];
const OPTIONS = { timeout: 5_000, images: false };

describe("JevClient token usage", () => {
	test("reports the input tokens Jev billed", async () => {
		const result = await jevReplying({ input_tokens: 1_234 }).score(
			{ target: { content: "hi" } },
			CHECKS,
			OPTIONS
		);

		expect(result.ok && result.inputTokens).toBe(1_234);
	});

	test("estimates them when Jev doesn't say", async () => {
		const result = await jevReplying({ input_tokens: null }).score(
			{ target: { content: "hi" } },
			CHECKS,
			OPTIONS
		);

		expect(result.ok && result.inputTokens).toBeGreaterThan(0);
	});

	test("costs nothing when there's nothing to ask", async () => {
		const result = await jevReplying({ input_tokens: 999 }).score(
			{ target: { content: "hi" } },
			[],
			OPTIONS
		);

		expect(result.ok && result.inputTokens).toBe(0);
	});
});
