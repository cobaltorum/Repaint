import { describe, expect, test } from "vitest";
import { parseDuration } from "../src/Duration.js";

describe("parseDuration", () => {
	test.each([
		["30s", 30_000],
		["10m", 600_000],
		["1h", 3_600_000],
		["7d", 604_800_000],
		["2 weeks", 1_209_600_000],
		["  1d  ", 86_400_000],
		["0s", 0]
	])("reads %j", (input, expected) => {
		expect(parseDuration(input)).toBe(expected);
	});

	test("a bare number is seconds", () => {
		expect(parseDuration("90")).toBe(90_000);
		expect(parseDuration("1.5")).toBe(1_500);
	});

	test.each(["", "   ", "soon", "-5m", "1d2h", "Infinity"])("refuses %j", input => {
		expect(parseDuration(input)).toBeNull();
	});
});
