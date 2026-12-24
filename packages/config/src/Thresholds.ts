import { createHash } from "node:crypto";
import { InfractionAction } from "@repaint/database";
import {
	compileResponse,
	CommonResponseVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions,
	InfractionVariableDefinitions,
	ResponseTemplateSchema,
	ResponseTemplateCompilationError
} from "@repaint/responses";
import { PermanentExpirationRegex } from "@repaint/utils";
import { z } from "zod";

import {
	createMessageSettings,
	hasUniqueActionTypes,
	OptionalRoleListSchema,
	RoleListSchema,
	validateMessageTargets
} from "./Actions.js";
import { createInfractionsActionSchema } from "./automod/Schema.js";

/**
 * The most actions one threshold can run.
 */
export const MaximumThresholdActions = 10;

/**
 * Variables describing the threshold that was reached.
 */
export const ThresholdVariableDefinitions = {
	threshold_count: {
		type: "number",
		description: "How many infractions the threshold needs.",
		example: 3
	},
	threshold_window: {
		type: "string",
		description: "The time the infractions must fall within, or nothing without a limit.",
		example: "7 days",
		nullable: true
	},
	threshold_action: {
		type: "string",
		description: "The kind of infraction the threshold counts.",
		example: "Warn"
	},
	threshold_type: {
		type: "string",
		description: "Whether the threshold counts moderators' or automatic infractions.",
		example: "Manual"
	}
} as const;

/**
 * Variables available to a threshold's messages: the infraction that reached it, its target,
 * Repaint as the executor, and the threshold.
 */
export const ThresholdMessageVariableDefinitions = {
	...CommonResponseVariableDefinitions,
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions,
	...ThresholdVariableDefinitions
};

/**
 * The default message a threshold posts or sends.
 */
const DefaultThresholdTemplate = {
	content: "${target_mention} (`${target_id}`) reached ${threshold_count} ${threshold_action} infractions.",
	allowed_mentions: { parse: [] }
};

/**
 * The actions a threshold can run, in order.
 */
export const ThresholdActionSchema = z.discriminatedUnion("type", [
	createInfractionsActionSchema({
		/**
		 * Whether the actions after this punishment, from the punishments settings, run too.
		 */
		run_actions: z.boolean().default(true)
	}),
	z.object({
		/**
		 * Adds the selected roles without replacing existing roles.
		 */
		type: z.literal("AddRoles"),

		/**
		 * The roles added to the member.
		 */
		roles: RoleListSchema
	}),
	z.object({
		/**
		 * Removes only the selected roles.
		 */
		type: z.literal("RemoveRoles"),

		/**
		 * The roles removed from the member.
		 */
		roles: RoleListSchema
	}),
	z.object({
		/**
		 * Replaces the member's editable roles while retaining managed or higher roles.
		 */
		type: z.literal("SetRoles"),

		/**
		 * The replacement roles; an empty list removes all editable roles.
		 */
		roles: OptionalRoleListSchema
	}),
	z.object({
		/**
		 * Posts a message in a channel.
		 */
		type: z.literal("CreateMessage"),

		/**
		 * The message, rendered with threshold message variables.
		 */
		template: ResponseTemplateSchema.default(DefaultThresholdTemplate),

		...createMessageSettings()
	}),
	z.object({
		/**
		 * Sends the member a direct message.
		 */
		type: z.literal("DirectMessage"),

		/**
		 * The message, rendered with threshold message variables.
		 */
		template: ResponseTemplateSchema.default(DefaultThresholdTemplate)
	})
]);

/**
 * One action a threshold runs.
 */
export type ThresholdAction = z.infer<typeof ThresholdActionSchema>;

/**
 * The source of infractions counted by a threshold.
 */
export const InfractionThresholdTypeSchema = z.enum(["Manual", "Automatic"]);

/**
 * The source of infractions counted by a threshold.
 */
export type InfractionThresholdType = z.infer<typeof InfractionThresholdTypeSchema>;

/**
 * Infractions a threshold can count.
 */
const CountedActionSchema = z.enum([
	InfractionAction.Warn,
	InfractionAction.Mute,
	InfractionAction.Kick,
	InfractionAction.Ban
]);

/**
 * The schema for one infraction threshold.
 */
export const InfractionThresholdSchema = z
	.object({
		/** Identifies the threshold, so changing it doesn't make it run again for the same member. */
		id: z
			.string()
			.trim()
			.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),

		/** The type of infractions the threshold counts. */
		action: CountedActionSchema,

		/** Whether the threshold counts moderator-issued or bot-issued infractions. */
		type: InfractionThresholdTypeSchema.default("Manual"),

		/** The number of infractions required to reach the threshold. */
		count: z.number().int().positive(),

		/** The time window in milliseconds in which the infractions must occur. */
		time_window: z.number().int().positive().optional(),

		/** What the threshold does, in order. */
		actions: z
			.array(ThresholdActionSchema)
			.min(1, "Add at least one action.")
			.max(MaximumThresholdActions)
			.refine(
				hasUniqueActionTypes,
				"Only Create Message actions can be added more than once."
			)
			.refine(
				actions =>
					actions.filter(action => action.type === "DirectMessage").length <= 1,
				"Only one Direct Message action can be added."
			),

		/** Whether every further qualifying infraction runs the actions again. */
		repeat_punishment: z.boolean().default(false)
	})
	.superRefine((threshold, context) => {
		for (const [index, action] of threshold.actions.entries()) {
			if (action.type !== "CreateMessage" && action.type !== "DirectMessage") continue;

			if (action.type === "CreateMessage")
				validateMessageTargets({
					action,
					variables: ThresholdMessageVariableDefinitions,
					path: ["actions", index],
					context
				});

			try {
				compileResponse("normal", ThresholdMessageVariableDefinitions, action.template);
			} catch (error) {
				if (!(error instanceof ResponseTemplateCompilationError)) throw error;

				context.addIssue({
					code: "custom",
					path: ["actions", index, "template", ...error.path],
					message: error.message
				});
			}
		}
	});

/**
 * An infraction threshold.
 */
export type InfractionThreshold = z.infer<typeof InfractionThresholdSchema>;

/**
 * Moves thresholds saved with one punishment to a list of actions. The id is the key the bot
 * stored on that punishment's infractions, so the history it already has still counts.
 *
 * @param config A stored config, in any shape.
 * @returns The config with its thresholds in the current shape.
 */
export function migrateThresholds(config: unknown): unknown {
	const infractions = (config as { infractions?: { thresholds?: unknown } } | null)?.infractions;
	if (!Array.isArray(infractions?.thresholds)) return config;

	const thresholds = infractions.thresholds as Record<string, unknown>[];
	if (!thresholds.some(threshold => "punishment_action" in threshold)) return config;

	return {
		...(config as object),
		infractions: {
			...infractions,
			thresholds: thresholds.map(threshold =>
				"punishment_action" in threshold ? migrateThreshold(threshold) : threshold
			)
		}
	};
}

/**
 * Moves one threshold saved with one punishment to a list of actions.
 *
 * @param threshold The stored threshold.
 * @returns The threshold with an id and actions.
 */
function migrateThreshold(threshold: Record<string, unknown>): Record<string, unknown> {
	const { punishment_action: punishment, punishment_duration: duration, ...rest } = threshold;
	const action = String(punishment);
	const window = typeof threshold.time_window === "number" ? threshold.time_window : null;
	const type = threshold.type ?? "Manual";
	const within = window ? ` within ${formatWindow(window)}` : "";
	const reason = `Reaching or exceeding ${String(threshold.count)} ${String(type).toLowerCase()} ${PluralNames[String(threshold.action)]?.toLowerCase()}${within}.`;
	const timed =
		duration == null || PermanentExpirationRegex.test(String(duration)) ? null : duration;
	const entry =
		action === "Kick"
			? { reason, notify_target: null, run_actions: true }
			: action === "Mute"
				? { reason, duration, notify_target: null, run_actions: true }
				: { reason, duration: timed, notify_target: null, run_actions: true };

	return {
		...rest,
		id: legacyThresholdKey({
			action: threshold.action,
			type,
			count: threshold.count,
			window,
			punishment,
			duration: duration ?? null
		}),
		actions: [
			{
				type: "CreateInfractions",
				warn: null,
				mute: null,
				kick: null,
				ban: null,
				[action.toLowerCase()]: entry
			}
		]
	};
}

/**
 * The plural names the bot used in threshold reasons.
 */
const PluralNames: Readonly<Record<string, string>> = {
	Warn: "Warnings",
	Mute: "Mutes",
	Kick: "Kicks",
	Ban: "Bans"
};

/**
 * Formats a window the way the bot's reasons did, as the `ms` package's long format.
 *
 * @param window The window in milliseconds.
 * @returns Such as "7 days" or "1 hour".
 */
function formatWindow(window: number): string {
	const units: [number, string][] = [
		[86_400_000, "day"],
		[3_600_000, "hour"],
		[60_000, "minute"],
		[1_000, "second"]
	];

	for (const [size, name] of units)
		if (window >= size)
			return `${Math.round(window / size)} ${name}${window >= size * 1.5 ? "s" : ""}`;

	return `${window} ms`;
}

/**
 * Computes the key the bot stored on a threshold's punishments before thresholds had ids.
 *
 * @param values The threshold's old behavior-defining values.
 * @returns The SHA-256 hex digest.
 */
function legacyThresholdKey(values: {
	action: unknown;
	type: unknown;
	count: unknown;
	window: number | null;
	punishment: unknown;
	duration: unknown;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				values.action,
				values.type,
				values.count,
				values.window,
				values.punishment,
				values.duration
			])
		)
		.digest("hex");
}
