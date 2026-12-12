import { describe, expect, test } from "bun:test";

import {
	buildScoreQuestions,
	EVIDENCE_RUBRIC,
	questionKey,
	UNTRUSTED_CONTENT_INSTRUCTION
} from "@lib/detection/content/Classifiers.js";

const CHECKS = [
	{ id: "harassment", instructions: "Targeted insults." },
	{ id: "spam", instructions: "Repeated ads." }
];

describe("buildScoreQuestions", () => {
	test("asks one question per check, keyed by its position", () => {
		const questions = buildScoreQuestions(CHECKS);

		expect(Object.keys(questions)).toEqual([questionKey(0), questionKey(1)]);
		expect(questionKey(1)).toBe("c1");
	});

	test("prefixes every check with the untrusted-content instruction", () => {
		const questions = buildScoreQuestions(CHECKS);
		const asked = JSON.stringify(questions.c0);

		expect(asked).toContain(JSON.stringify(UNTRUSTED_CONTENT_INSTRUCTION).slice(1, -1));
		expect(asked).toContain("Targeted insults.");
		for (const level of EVIDENCE_RUBRIC) expect(asked).toContain(level);
	});

	test("asks nothing when there's nothing to check", () => {
		expect(buildScoreQuestions([])).toEqual({});
	});
});
