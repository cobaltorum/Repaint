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
