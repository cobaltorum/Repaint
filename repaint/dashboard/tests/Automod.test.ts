import { describe, expect, test } from "bun:test";

import { isSubpage } from "@/lib/Pages";
import { readValues } from "@/pages/automod/ai/Steps";

describe("readValues", () => {
	test("reads numbers and true or false as themselves, the rest as text", () => {
		expect(readValues(" 1, spam ,true, 2.5,, false ")).toEqual([1, "spam", true, 2.5, false]);
	});
});

test("every Auto Moderation subpage has an address", () => {
	for (const path of [
		"native",
		"advanced",
		"ai",
		"ai/flows",
		"plugins",
		"join-protection",
		"slowmode",
		"dictionaries"
	])
		expect(isSubpage("automod", path.split("/"))).toBe(true);
	expect(isSubpage("automod", ["nowhere"])).toBe(false);
});
