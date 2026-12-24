import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { GuildConfigSchema } from "../src/index.js";

describe("threshold migration", () => {
	it("keeps the key the bot stored on old thresholds' punishments", () => {
		const config = GuildConfigSchema.parse({
			infractions: {
				thresholds: [
					{
						action: "Warn",
						type: "Manual",
						count: 3,
						time_window: 604_800_000,
						punishment_action: "Mute",
						punishment_duration: "1h",
						repeat_punishment: false
					}
				]
			}
		});
		const [threshold] = config.infractions.thresholds;
		const key = createHash("sha256")
			.update(JSON.stringify(["Warn", "Manual", 3, 604_800_000, "Mute", "1h"]))
			.digest("hex");

		expect(threshold?.id).toBe(key);
		expect(threshold?.actions).toEqual([
			{
				type: "CreateInfractions",
				warn: null,
				mute: {
					reason: "Reaching or exceeding 3 manual warnings within 7 days.",
					duration: "1h",
					notify_target: null,
					run_actions: true
				},
				kick: null,
				ban: null
			}
		]);
	});

	it("turns a permanent ban into a ban without a duration", () => {
		const config = GuildConfigSchema.parse({
			infractions: {
				thresholds: [
					{
						action: "Mute",
						count: 2,
						punishment_action: "Ban",
						punishment_duration: "permanent"
					}
				]
			}
		});

		expect(config.infractions.thresholds[0]?.actions[0]).toMatchObject({
			type: "CreateInfractions",
			ban: { duration: null, delete_message_seconds: 0 }
		});
	});
});
