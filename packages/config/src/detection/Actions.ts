import { InfractionAction } from "@repaint/database";
import { MaximumMuteDuration, MinimumMuteDuration } from "@repaint/utils/constants";
import { parseDuration } from "@repaint/utils/duration";
import { z } from "zod";

/**
 * A punishment a flow issues.
 */
export const InfractionStepSchema = z
	.object({
		type: z.literal("Infraction"),

		/** The punishment, applied through the same path as moderator commands. */
		action: z.enum([
			InfractionAction.Warn,
			InfractionAction.Mute,
			InfractionAction.Kick,
			InfractionAction.Ban
		]),

		/** How long it lasts, such as `1h`. Mutes need one, and kicks can't have one. */
		duration: z.string().trim().max(50).nullable().default(null),

		/** The reason stored with the infraction, or null for the flow's default. */
		reason: z.string().trim().min(1).max(1_024).nullable().default(null)
	})
	.superRefine((step, context) => {
		const reject = (message: string): void =>
			context.addIssue({ code: "custom", path: ["duration"], message });

		if (step.action === InfractionAction.Kick) {
			if (step.duration !== null) reject("A kick can't have a duration.");
			return;
		}

		if (step.duration === null) {
			if (step.action === InfractionAction.Mute) reject("A mute needs a duration.");
			return;
		}

		const duration = parseDuration(step.duration);

		if (duration === null || duration <= 0) return reject("Use a duration such as 1h or 7d.");

		if (
			step.action === InfractionAction.Mute &&
			(duration < MinimumMuteDuration || duration > MaximumMuteDuration)
		)
			reject("A mute lasts from 1 minute to 28 days.");
	});

/**
 * Deletes the messages that justified the action.
 */
export const DeleteContentStepSchema = z.object({ type: z.literal("DeleteContent") });

/**
 * Posts or updates the case's alert.
 */
export const NotifyStepSchema = z.object({ type: z.literal("Notify") });

/**
 * Writes the case to the detection log.
 */
export const LogStepSchema = z.object({ type: z.literal("Log") });

/**
 * The most messages one question to Jev may cover.
 */
export const MAX_ASKED_MESSAGES = 20;

/**
 * Asks Jev one custom signal about the case's flagged messages and its member's recent ones, once
 * for each case and signal. What Jev finds arrives as a signal that asks nothing more.
 */
export const AskJevStepSchema = z.object({
	type: z.literal("AskJev"),

	/** The custom signal. */
	signal: z.string().regex(/^[a-z0-9][a-z0-9_]{0,31}$/, "Choose a custom signal."),

	/** The most messages asked about. */
	messages: z.number().int().min(1).max(MAX_ASKED_MESSAGES).default(10)
});

/**
 * One thing a flow does about a case, with the settings it's stored, run, undone, and shown with.
 */
export const DetectionActionConfigSchema = z.discriminatedUnion("type", [
	DeleteContentStepSchema,
	InfractionStepSchema,
	NotifyStepSchema,
	LogStepSchema,
	AskJevStepSchema
]);
