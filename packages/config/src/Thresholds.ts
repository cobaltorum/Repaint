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
