import { expect, test } from "bun:test";
import type { DashboardBotError } from "@repaint/dashboard-contracts";

import { errorKind, fixTarget, groupErrors, matchesSearch } from "@/lib/Errors";

const error = (overrides: Partial<DashboardBotError>): DashboardBotError => ({
	id: "a".repeat(32),
	title: "Missing permissions",
	description: "Repaint can't send messages in <#1>.",
	solution: "Give Repaint Send Messages.",
	operation: "Send a server log.",
	code: "50013",
	channelId: "1",
	targetId: null,
	responseKey: null,
	ruleId: null,
	occurrences: 1,
	firstSeenAt: "2026-12-01T00:00:00.000Z",
	lastSeenAt: "2026-12-01T00:00:00.000Z",
	...overrides
});

test("the same error in different channels and days is one row, newest first", () => {
	const groups = groupErrors([
		error({ id: "1".repeat(32), channelId: "1", occurrences: 2 }),
		error({ id: "2".repeat(32), channelId: "2", lastSeenAt: "2026-12-03T00:00:00.000Z" }),
		error({ id: "3".repeat(32), title: "Other", lastSeenAt: "2026-12-02T00:00:00.000Z" })
	]);

	expect(groups.map(group => group.latest.title)).toEqual(["Missing permissions", "Other"]);
	expect(groups[0]!.occurrences).toBe(3);
	expect(groups[0]!.channelIds).toEqual(["2", "1"]);
	expect(groups[0]!.latest.id).toBe("2".repeat(32));
});

test("errors are sorted into kinds and point to the setting behind them", () => {
	expect(errorKind(error({}))).toBe("logs");
	expect(errorKind(error({ operation: "Send an automod alert.", channelId: null }))).toBe(
		"automod"
	);
	expect(errorKind(error({ operation: "Deliver a report review message." }))).toBe("reviews");

	const [response] = groupErrors([
		error({
			operation: "Send a response that was too long for Discord.",
			responseKey: "ban.done"
		})
	]);

	expect(fixTarget(response!)).toEqual({
		page: "responses/ban.done",
		label: "Edit this message"
	});
	expect(fixTarget(groupErrors([error({})])[0]!)).toEqual({
		page: "logging",
		label: "Open Logging"
	});
});

test("search matches channel names as well as the text", () => {
	const [group] = groupErrors([error({})]);

	expect(matchesSearch(group!, "mod-logs", () => "mod-logs")).toBe(true);
	expect(matchesSearch(group!, "permissions send", () => "x")).toBe(true);
	expect(matchesSearch(group!, "banana", () => "x")).toBe(false);
});
