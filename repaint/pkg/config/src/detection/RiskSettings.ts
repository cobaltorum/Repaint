import { z } from "zod";

import { LogWebhookSchema } from "../Logging.js";
import type { Immutable } from "./Types.js";

/**
 * Whether a check runs. Every check is off until the server turns it on.
 */
const SWITCH = z.boolean().default(false);

/**
 * A whole number within bounds, with a starting value.
 *
 * @param minimum The least it may be.
 * @param maximum The most it may be.
 * @param initial Its starting value.
 * @returns The schema.
 */
function whole(minimum: number, maximum: number, initial: number) {
	return z.number().int().min(minimum).max(maximum).default(initial);
}

/**
 * A server's Risk Analysis checks, each with its own switch and numbers.
 */
export const RiskSettingsSchema = z.object({
	/** How long a check waits before it tells of the same subject again, in minutes. */
	cooldown_minutes: whole(1, 1_440, 10),

	young_account: z
		.object({
			enabled: SWITCH,
			/** An account younger than this is young. */
			younger_than_days: whole(1, 365, 14)
		})
		.prefault({}),

	banned_name: z
		.object({
			enabled: SWITCH,
			/** How alike a name must be to a banned member's, as a percentage. */
			alike_percent: whole(50, 100, 80),
			/** How long a ban's names are kept and compared. */
			banned_within_days: whole(1, 90, 30),

			/** Whether joiners' avatars are compared with banned members' too. */
			compare_avatars: SWITCH,

			/** How alike an avatar's fingerprint must be, in %. */
			avatar_alike_percent: whole(80, 100, 90),

			/** The confidence of an avatar alike with no name alike, in %. */
			avatar_alone_percent: whole(1, 100, 45)
		})
		.prefault({}),

	quick_return: z
		.object({
			enabled: SWITCH,
			/** How soon after a kick or a lifted ban a join counts. */
			within_days: whole(1, 90, 7)
		})
		.prefault({}),

	linked_banned: z.object({ enabled: SWITCH }).prefault({}),

	join_wave: z
		.object({
			enabled: SWITCH,
			joins: whole(2, 1_000, 10),
			within_seconds: whole(5, 3_600, 60)
		})
		.prefault({}),

	copy_paste: z
		.object({
			enabled: SWITCH,
			/** How many recent joiners must post near-identical messages. */
			members: whole(2, 20, 3),
			joined_within_hours: whole(1, 168, 24)
		})
		.prefault({}),

	mass_mention: z
		.object({
			enabled: SWITCH,
			/** The members and roles one message must mention. */
			mentions: whole(2, 100, 8)
		})
		.prefault({}),

	channel_spike: z
		.object({
			enabled: SWITCH,
			/** The messages in a minute a channel must reach before it can spike. */
			messages_per_minute: whole(5, 1_000, 20),
			/** How many times its usual rate. */
			times_usual: whole(2, 100, 4)
		})
		.prefault({}),

	flag_surge: z
		.object({
			enabled: SWITCH,
			signals: whole(2, 1_000, 5),
			within_minutes: whole(1, 60, 5)
		})
		.prefault({}),

	hostile_channel: z
		.object({
			enabled: SWITCH,
			/** The mean of OpenAI's scores that makes a channel hostile, from 0 to 1. */
			mean_score: z.number().min(0.05).max(1).default(0.4),
			/** How many sampled messages the mean is taken over. */
			messages: whole(5, 200, 20),

			/** The most of a server's messages sampled a minute, when no scan asked already. */
			samples_per_minute: whole(1, 20, 20)
		})
		.prefault({}),

	name_rule: z.object({ enabled: SWITCH }).prefault({}),

	join_screen: z.object({ enabled: SWITCH }).prefault({}),

	/** Where active peaks are posted. Their messages hold nothing anyone wrote. */
	peaks: z
		.object({
			/** The channel's webhook, or null to post none. */
			webhook: LogWebhookSchema.nullable().default(null),

			/** Roles mentioned when a peak starts. */
			mention_roles: z
				.array(z.string().regex(/^\d{17,20}$/))
				.max(10)
				.default([]),

			/** How soon after a peak was posted the same one isn't posted again, in minutes. */
			repeat_after_minutes: whole(1, 1_440, 10)
		})
		.prefault({})
});

/**
 * A server's Risk Analysis checks.
 */
export type RiskSettings = Immutable<z.output<typeof RiskSettingsSchema>>;

/**
 * A Risk Analysis check, by the name of its settings.
 */
export type RiskCheck = Exclude<keyof RiskSettings, "cooldown_minutes" | "peaks">;
