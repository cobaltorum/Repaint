import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { nextId, nextIds, parseRecordId } from "@repaint/database";

import {
	GUILD_A,
	GUILD_B,
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	createHarness,
	Harness
} from "./Harness.js";

describe.skipIf(!TEST_DATABASE_URL)("record IDs", () => {
	let harness: Harness;

	beforeAll(async () => {
		harness = await createHarness();
	}, HOOK_TIMEOUT_MS);

	beforeEach(() => harness.reset());

	afterAll(() => harness?.close(), HOOK_TIMEOUT_MS);

	test("count from 1 in each server and for each table", async () => {
		const { database } = harness;

		expect(await nextId(database, GUILD_A, "Infraction")).toBe(1);
		expect(await nextId(database, GUILD_A, "Infraction")).toBe(2);
		expect(await nextId(database, GUILD_B, "Infraction")).toBe(1);
		expect(await nextId(database, GUILD_A, "ModeratorNote")).toBe(1);
		expect(await nextIds(database, GUILD_A, "Infraction", 3)).toEqual([3, 4, 5]);
	});

	test("never hand out the same ID twice at once", async () => {
		const ids = await Promise.all(
			Array.from({ length: 20 }, () => nextId(harness.database, GUILD_A, "Infraction"))
		);

		expect(new Set(ids).size).toBe(20);
		expect(Math.max(...ids)).toBe(20);
	});
});

describe("parseRecordId", () => {
	test("reads an ID with or without its #", () => {
		expect(parseRecordId("42")).toBe(42);
		expect(parseRecordId(" #7 ")).toBe(7);
		expect(parseRecordId("2147483647")).toBe(2_147_483_647);
	});

	test("refuses what isn't an ID", () => {
		for (const value of [
			"0",
			"2147483648",
			"abc",
			"#",
			"",
			null,
			undefined,
			"1234567890123456789"
		])
			expect(parseRecordId(value)).toBeNull();
	});
});
