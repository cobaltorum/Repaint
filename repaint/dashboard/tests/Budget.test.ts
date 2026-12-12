import { describe, expect, test } from "bun:test";
import { budgetLine } from "@/lib/ModerationDashboard";

// January 1, 2027, 00:00 UTC.
const RESETS = 1_798_761_600;

describe("budgetLine", () => {
	test("shows the share used, the reset, and the scans left at the server's own rate", () => {
		expect(
			budgetLine({
				tokensThisMonth: 2_750_000,
				scansThisMonth: 1_100,
				tokensPerMonth: 11_000_000,
				budgetResetsAt: RESETS
			})
		).toBe(
			"25% of this month's AI budget used, resetting January 1. About 3,300 scans left at this month's rate."
		);
	});

	test("leaves the estimate out before the first scan", () => {
		expect(
			budgetLine({
				tokensThisMonth: 0,
				scansThisMonth: 0,
				tokensPerMonth: 11_000_000,
				budgetResetsAt: RESETS
			})
		).toBe("0% of this month's AI budget used, resetting January 1.");
	});

	test("says scanning is paused once the budget is used up", () => {
		expect(
			budgetLine({
				tokensThisMonth: 11_200_000,
				scansThisMonth: 5_000,
				tokensPerMonth: 11_000_000,
				budgetResetsAt: RESETS
			})
		).toBe(
			"This month's AI budget is used up, so AI scanning is paused until January 1. Automod keeps working."
		);
	});
});
