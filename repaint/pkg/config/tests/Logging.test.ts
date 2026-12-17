import { expect, test } from "vitest";
import { GuildConfigSchema } from "../src/index.js";

const WEBHOOK = {
	url: "https://discord.com/api/webhooks/1/token",
	channel_id: "400000000000000001"
};

test("a channel can only be picked once for a log", () => {
	const result = GuildConfigSchema.safeParse({
		logging: { infractions: { webhooks: [WEBHOOK, WEBHOOK] } }
	});

	expect(result.success).toBe(false);
});

test("older configs keep their log channels", () => {
	const { logging } = GuildConfigSchema.parse({
		logging: {
			infractions: { webhook: WEBHOOK, ignored_users: ["300000000000000001"] },
			messages: { webhook: null },
			quick_actions: { webhook: WEBHOOK, ignored_channels: ["400000000000000002"] },
			quick_action_results: { webhook: WEBHOOK }
		}
	});

	expect(logging.infractions).toMatchObject({
		webhooks: [WEBHOOK],
		ignored_users: ["300000000000000001"]
	});
	expect(logging.messages.webhooks).toEqual([]);
	expect(logging.quick_mutes).toEqual(logging.quick_purges);
	expect(logging.quick_mutes).toMatchObject({
		webhooks: [WEBHOOK],
		ignored_channels: ["400000000000000002"]
	});
	expect(logging.quick_mute_results.webhooks).toEqual([WEBHOOK]);
	expect(logging.quick_purge_results.webhooks).toEqual([WEBHOOK]);
	expect(logging.reports.webhooks).toEqual([]);
});
