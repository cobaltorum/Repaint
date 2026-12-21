import { expect, test } from "vitest";
import { TIER_LIMITS } from "@repaint/config/tiers";
import {
	PLAN_GROUPS,
	deletesMore,
	describeKey,
	describePlan,
	formatLimit,
	readStore,
	type CleanupRule
} from "@/pages/PlanPage";

const rule: CleanupRule = {
	enabled: true,
	trigger_percent: 90,
	target_percent: 80,
	older_than_ms: null,
	bypass_overflow: false
};
const grant = (tier: number, expiresAt: string | null) => ({
	id: 1,
	tier,
	source: "Key" as const,
	createdAt: "2026-01-01T00:00:00Z",
	expiresAt
});

test("describePlan names the plan and its end", () => {
	expect(describePlan("Cozy", 0, "Swatch", [])).toBe("Cozy is on Swatch, the free plan.");
	expect(describePlan("Cozy", 1, "Paintbrush", [grant(1, null)])).toBe(
		"Cozy is on Paintbrush, with no end date."
	);
	expect(
		describePlan("Cozy", 1, "Paintbrush", [
			grant(1, "2026-12-25T12:00:00Z"),
			grant(1, "2026-03-01T12:00:00Z")
		])
	).toBe("Cozy is on Paintbrush until 25 December 2026.");
});

test("describeKey says what a key gives", () => {
	expect(describeKey({ tierName: "Paintbrush", durationMs: 30 * 86_400_000 })).toBe(
		"Paintbrush for 30 days"
	);
	expect(describeKey({ tierName: "Paintbrush", durationMs: null })).toBe(
		"Paintbrush, with no end date"
	);
});

test("readStore reports full, cleaning and ok", () => {
	expect(readStore(50, 100, rule).state).toBe("ok");
	expect(readStore(95, 100, rule)).toEqual({ percent: 95, state: "cleaning" });
	expect(readStore(95, 100, { ...rule, enabled: false }).state).toBe("ok");
	expect(readStore(150, 100, rule)).toEqual({ percent: 100, state: "full" });
	expect(readStore(10, 100, rule, true).state).toBe("full");
	expect(readStore(null, 100, rule)).toEqual({ percent: 0, state: "ok" });
});

test("deletesMore catches every change that removes more", () => {
	const off = { ...rule, enabled: false };

	expect(deletesMore(off, rule)).toBe(false);
	expect(deletesMore(rule, off)).toBe(false);
	expect(deletesMore(rule, rule)).toBe(false);
	expect(deletesMore(rule, { ...rule, target_percent: 50 })).toBe(true);
	expect(deletesMore(rule, { ...rule, trigger_percent: 80, target_percent: 70 })).toBe(true);
	expect(deletesMore(rule, { ...rule, target_percent: 85 })).toBe(false);

	const aged = { ...rule, older_than_ms: 7 * 86_400_000 };

	expect(deletesMore(aged, rule)).toBe(true);
	expect(deletesMore(rule, aged)).toBe(false);
	expect(deletesMore(aged, { ...aged, bypass_overflow: true })).toBe(true);
});

test("formatLimit reads units", () => {
	expect(formatLimit(8 * 1024 ** 3, "bytes")).toBe("8 GB");
	expect(formatLimit(14, "days")).toBe("14 days");
	expect(formatLimit(Infinity, "days")).toBe("No limit");
	expect(formatLimit(50_000, "scans")).toBe("50,000");
});

test("every compared limit exists", () => {
	for (const group of PLAN_GROUPS)
		for (const [key] of group.rows) expect(TIER_LIMITS[key]).toBeDefined();
});
