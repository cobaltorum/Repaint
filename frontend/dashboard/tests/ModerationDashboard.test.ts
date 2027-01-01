import { expect, test } from "vitest";
import {
	formatChannel,
	formatPerson,
	parseCaseSearch,
	parseMemberSearch,
	describePipeline,
	tabulateModeration
} from "@/lib/ModerationDashboard";
import { RETURN_PATH_PATTERN } from "@/server/Session";

test("formatPerson shows the username only when it differs", () => {
	expect(formatPerson({ id: "1", name: "Ann", username: "ann" })).toBe("Ann (@ann)");
	expect(formatPerson({ id: "1", name: "ann", username: "ann" })).toBe("ann");
	expect(formatPerson({ id: "1", name: null, username: "ann" })).toBe("@ann");
	expect(formatPerson({ id: "123", name: null, username: null })).toBe("123");
});

test("formatChannel hides a channel the viewer can't see", () => {
	expect(formatChannel({ id: "1234567890", name: null })).toBe("Channel …7890");
	expect(formatChannel({ id: "1", name: "general" })).toBe("#general");
});

test("describePipeline says scanning is off without lines about the plan", () => {
	expect(describePipeline({ state: "off" }).isWorking).toBe(false);
});

test("a moderation dashboard address survives logging in, and nothing else new does", () => {
	expect(RETURN_PATH_PATTERN.test("/moderation")).toBe(true);
	expect(RETURN_PATH_PATTERN.test("/moderation/123456789012345678")).toBe(true);
	expect(RETURN_PATH_PATTERN.test("/redeem?guild=123456789012345678")).toBe(true);
	expect(RETURN_PATH_PATTERN.test("/moderation/123456789012345678/x")).toBe(false);
	expect(RETURN_PATH_PATTERN.test("//evil.example")).toBe(false);
});

test("parseCaseSearch keeps only valid filters from the address", () => {
	const search = parseCaseSearch({
		member: "123456789012345678",
		page: "3",
		case: "42",
		sort: "nonsense",
		from: "2026-01-01",
		to: "tomorrow"
	});

	expect(search.member).toBe("123456789012345678");
	expect(search.page).toBe(3);
	expect(search.case).toBe(42);
	expect(parseCaseSearch({ case: 42 }).case).toBe(42);
	expect(parseCaseSearch({ case: 0 }).case).toBeUndefined();
	expect(search.sort).toBeUndefined();
	expect(search.from).toBe("2026-01-01");
	expect(search.to).toBeUndefined();
	expect(parseCaseSearch({ page: "1", member: "12" })).toMatchObject({
		page: undefined,
		member: undefined
	});
});

test("parseMemberSearch drops an ID the router read as a number", () => {
	expect(parseMemberSearch({ member: 123456789012345680, page: "2" })).toEqual({ page: 2 });
	expect(parseMemberSearch({ member: "123", section: "notes" })).toEqual({
		member: "123",
		section: "notes"
	});
});

test("tabulateModeration adds up the ways a moderator acted, and filters", () => {
	const ann = { id: "1", name: "Ann", username: "ann" };
	const entries = [
		{ person: ann, source: "Moderator", counts: { warn: 2, ban: 1 } },
		{ person: ann, source: "Native", counts: { ban: 4 } },
		{ person: null, source: "Automatic", counts: { mute: 9 } }
	] as const;

	expect(tabulateModeration(entries, {})).toEqual({
		actions: ["warn", "mute", "ban"],
		rows: [
			{ key: "1", person: ann, counts: [2, 0, 5] },
			{ key: "automatic", person: null, counts: [0, 9, 0] }
		]
	});
	expect(tabulateModeration(entries, { source: "Native" })).toEqual({
		actions: ["ban"],
		rows: [{ key: "1", person: ann, counts: [4] }]
	});
	expect(tabulateModeration(entries, { action: "ban" }).rows).toEqual([
		{ key: "1", person: ann, counts: [5] }
	]);
	expect(tabulateModeration(entries, { moderator: "automatic" }).actions).toEqual(["mute"]);
	expect(tabulateModeration(entries, { moderator: "1", action: "mute" }).rows).toEqual([]);
});
