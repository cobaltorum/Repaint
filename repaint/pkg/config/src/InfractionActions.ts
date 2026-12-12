import { z } from "zod";
import {
	compileResponse,
	CommonResponseVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions,
	InfractionVariableDefinitions,
	ResponseTemplateSchema,
	ResponseTemplateCompilationError
} from "@repaint/responses";

import {
	createMessageSettings,
	hasUniqueActionTypes,
	OptionalRoleListSchema,
	RoleListSchema,
	validateMessageTargets
} from "./Actions.js";

/**
 * Variables available to custom infraction action messages and their targets.
 */
const InfractionActionVariableDefinitions = {
	...CommonResponseVariableDefinitions,
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions
};

/**
 * Sends a rendered message to a configured guild channel.
 */
const CreateMessageActionSchema = z.object({
	/**
	 * Sends a rendered message, optionally as a reply that deletes itself later.
	 */
	type: z.literal("CreateMessage"),

	/**
	 * The message rendered with infraction, target, executor, and common variables.
	 */
	template: ResponseTemplateSchema.default({
		content: "${target_mention} received ${infraction_action}. Case `${infraction_id}`.",
		allowed_mentions: { parse: [] }
	}),

	...createMessageSettings()
});

/**
 * Side effects performed after a non-automod infraction succeeds.
 */
export const InfractionCustomActionSchema = z.discriminatedUnion("type", [
	z.object({
		/**
		 * Adds the selected roles without replacing existing roles.
		 */
		type: z.literal("AddRoles"),

		/**
		 * The roles added to the target member.
		 */
		roles: RoleListSchema
	}),
	z.object({
		/**
		 * Removes only the selected roles.
		 */
		type: z.literal("RemoveRoles"),

		/**
		 * The roles removed from the target member.
		 */
		roles: RoleListSchema
	}),
	z.object({
		/**
		 * Replaces the target's editable roles while retaining managed or higher roles.
		 */
		type: z.literal("SetRoles"),

		/**
		 * The replacement roles; an empty list removes all editable roles.
		 */
		roles: OptionalRoleListSchema
	}),
	CreateMessageActionSchema
]);

/**
 * Ordered custom actions for each punishment category.
 */
export const InfractionActionsConfigSchema = z
	.object({
		/**
		 * Actions performed after a warning.
		 */
		Warn: z
			.array(InfractionCustomActionSchema)
			.max(10)
			.refine(
				hasUniqueActionTypes,
				"Only Create Message and Alert actions can be added more than once."
			)
			.default([]),

		/**
		 * Actions performed after a mute.
		 */
		Mute: z
			.array(InfractionCustomActionSchema)
			.max(10)
			.refine(
				hasUniqueActionTypes,
				"Only Create Message and Alert actions can be added more than once."
			)
			.default([]),

		/**
		 * Messages sent after a kick, when role changes are no longer possible.
		 */
		Kick: z.array(CreateMessageActionSchema).max(10).default([]),

		/**
		 * Messages sent after a ban, when role changes are no longer possible.
		 */
		Ban: z.array(CreateMessageActionSchema).max(10).default([]),

		/**
		 * Actions performed after a mute is removed.
		 */
		Unmute: z
			.array(InfractionCustomActionSchema)
			.max(10)
			.refine(
				hasUniqueActionTypes,
				"Only Create Message and Alert actions can be added more than once."
			)
			.default([]),

		/**
		 * Messages sent after an unban, when the user is not a guild member.
		 */
		Unban: z.array(CreateMessageActionSchema).max(10).default([])
	})
	.superRefine((config, context) => {
		for (const [punishment, actions] of Object.entries(config)) {
			for (const [index, action] of actions.entries()) {
				if (action.type !== "CreateMessage") continue;

				validateMessageTargets({
					action,
					variables: InfractionActionVariableDefinitions,
					path: [punishment, index],
					context
				});

				try {
					compileResponse(
						"normal",
						InfractionActionVariableDefinitions,
						action.template
					);
				} catch (error) {
					if (!(error instanceof ResponseTemplateCompilationError)) throw error;

					context.addIssue({
						code: "custom",
						path: [punishment, index, "template", ...error.path],
						message: error.message
					});
				}
			}
		}
	});

/**
 * One validated custom infraction action.
 */
export type InfractionCustomAction = z.infer<typeof InfractionCustomActionSchema>;
