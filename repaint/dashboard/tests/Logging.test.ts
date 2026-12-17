import { expect, test } from "vitest";
import { GuildConfigSchema } from "@repaint/config";
import { RESPONSE_DEFINITIONS } from "@repaint/responses";

import { LOG_SECTIONS, describe, failuresByCategory } from "@/lib/Logging";

const categories = LOG_SECTIONS.flatMap(section => section.categories);

test("the page covers every logging category, and its messages and events exist", () => {
	const config = GuildConfigSchema.parse({}).logging as Record<string, Record<string, unknown>>;
	// Set on the Quick actions and Ban requests pages instead.
	const elsewhere = ["quick_mute_results", "quick_purge_results", "ban_request_results"];

	expect(categories.map(category => category.key).sort()).toEqual(
		Object.keys(config)
			.filter(key => !elsewhere.includes(key))
			.sort()
	);

	for (const category of categories) {
		for (const [key] of category.messages) expect(RESPONSE_DEFINITIONS).toHaveProperty([key]);
		if (category.events.length)
			expect(category.events.map(([name]) => name).sort()).toEqual(
				[...(config[category.key]!.events as string[])].sort()
			);
		for (const list of category.ignores) expect(config[category.key]).toHaveProperty(list);
	}
});

test("a closed card sums up its events and exclusions", () => {
	const messages = categories.find(category => category.key === "messages")!;

	expect(describe(messages, { webhooks: [], events: ["Delete", "Update", "BulkDelete"] })).toBe(
		"Logs everything"
	);
	expect(
		describe(messages, { webhooks: [], events: ["Delete"], ignored_channels: ["1", "2"] })
	).toBe("Logs deleted only · ignores 2 channels");
	expect(describe(messages, { webhooks: [], events: [] })).toBe("Logs nothing");
});

test("log failures are matched to their category", () => {
	const failures = failuresByCategory([
		{ responseKey: "logging.ban_done", lastSeenAt: "2026-12-01" },
		{ responseKey: "logging.message_delete", lastSeenAt: "2026-12-02" },
		{ responseKey: "ban.done", lastSeenAt: "2026-12-03" }
	] as never);

	expect([...failures.keys()].sort()).toEqual(["infractions", "messages"]);
});
