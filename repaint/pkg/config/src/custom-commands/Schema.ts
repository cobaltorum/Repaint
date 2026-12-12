import { ResponseTemplateSchema, type ResponseTemplate } from "@repaint/responses";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { z } from "zod";

import { DeletionDelaySchema } from "../Actions.js";
import { maximumTierLimit } from "../Tiers.js";
import { MaximumExpressionLength } from "./Expressions.js";
import { CustomCommandMessageSchema } from "./Messages.js";

/**
 * The most custom commands one server can have.
 */
export const MaximumCustomCommands = maximumTierLimit("custom_commands");

/**
 * The longest a Wait step can pause, in milliseconds.
 */
export const MaximumWait = 10_000;

/**
 * The most times a Repeat step can repeat its steps.
 */
export const MaximumRepeats = 50;

/**
 * The longest a Schedule step can delay its steps, in milliseconds.
 */
export const MaximumScheduleDelay = 30 * 24 * 60 * 60 * 1_000;

/**
 * The most steps one command can contain, counting nested steps.
 */
export const MaximumCustomCommandSteps = 100;

/**
 * The deepest steps may nest inside If and Switch.
 */
export const MaximumCustomCommandDepth = 8;

/**
 * Discord permissions a custom command can require of the member running it.
 */
export const CustomCommandPermissionSchema = z.enum([
	"Administrator",
	"ManageGuild",
	"ManageRoles",
	"ManageChannels",
	"ManageMessages",
	"ManageNicknames",
	"ManageThreads",
	"ModerateMembers",
	"KickMembers",
	"BanMembers",
	"ViewAuditLog",
	"MentionEveryone"
]);

/**
 * A Discord permission a custom command can require.
 */
export type CustomCommandPermission = z.infer<typeof CustomCommandPermissionSchema>;

/**
 * The value kinds a command argument can take.
 */
export const CustomCommandArgumentTypeSchema = z.enum([
	"string",
	"text",
	"integer",
	"number",
	"boolean",
	"user",
	"member",
	"channel",
	"role",
	"duration",
	"choice"
]);

/**
 * The value kind of a command argument.
 */
export type CustomCommandArgumentType = z.infer<typeof CustomCommandArgumentTypeSchema>;

/**
 * An argument, option, or step identifier: what Discord accepts as an option name.
 */
const ArgumentNameSchema = z
	.string()
	.trim()
	.regex(/^[a-z0-9_]{1,32}$/, "Use 1–32 lowercase letters, numbers, and underscores.");

/**
 * A step identifier that names the step's outputs.
 */
export const StepIdSchema = z
	.string()
	.trim()
	.regex(
		/^[a-z][a-z0-9_]{0,31}$/,
		"Start with a letter, then use up to 31 lowercase letters, numbers, and underscores."
	);

/**
 * An expression evaluated when the step runs.
 */
const ExpressionSchema = z
	.string()
	.trim()
	.min(1, "Enter an expression.")
	.max(MaximumExpressionLength);

/**
 * Text with `${variable}` interpolation, such as a reason.
 */
const TextSchema = z.string().max(2_000);

/**
 * One choice of a choice argument.
 */
const ArgumentChoiceSchema = z.object({
	/** The name shown to members. */
	name: z.string().trim().min(1).max(100),

	/** The value the command receives. */
	value: z.string().trim().min(1).max(100)
});

/**
 * One typed command argument.
 */
export const CustomCommandArgumentSchema = z
	.object({
		/** The option name, also used as `args.<name>`. */
		name: ArgumentNameSchema,

		/** The description Discord shows for the option. */
		description: z.string().trim().min(1).max(100),

		/** The kind of value. */
		type: CustomCommandArgumentTypeSchema,

		/** Whether the command cannot run without it. */
		required: z.boolean().default(false),

		/**
		 * Whether message commands take it by name, as `--name value`, instead of by position.
		 * Boolean flags need no value.
		 */
		flag: z.boolean().default(false),

		/** A one-letter alternative for a named argument, used as `-x`. */
		short: z
			.string()
			.regex(/^[a-z]$/, "Use one lowercase letter.")
			.nullable()
			.default(null),

		/** The lowest value of a number, or the shortest text. */
		min: z.number().nullable().default(null),

		/** The highest value of a number, or the longest text. */
		max: z.number().nullable().default(null),

		/** The choices of a choice argument. */
		choices: z.array(ArgumentChoiceSchema).max(25).default([]),

		/** The value used when an optional argument is left out. */
		default: z.union([z.string(), z.number(), z.boolean()]).nullable().default(null),

		/** The table whose keys slash commands suggest while a member types, or null. */
		autocomplete: StepIdSchema.nullable().default(null),

		/** What Repaint replies when the argument is missing or unusable; null keeps the default. */
		messages: z
			.object({
				/** The reply when a required argument is left out. */
				missing: CustomCommandMessageSchema,

				/** The reply when the value can't be used. */
				invalid: CustomCommandMessageSchema
			})
			.prefault({})
	})
	.superRefine((argument, context) => validateArgument(argument, context));

/**
 * One typed command argument.
 */
export type CustomCommandArgument = z.infer<typeof CustomCommandArgumentSchema>;

/**
 * What a failing action step does: stop with its error, or record it and continue.
 */
const OnErrorSchema = z.enum(["fail", "continue"]).default("fail");

/**
 * The infractions a Punish step can issue.
 */
export const CustomCommandPunishmentSchema = z.enum([
	"Warn",
	"Mute",
	"Kick",
	"Ban",
	"Unmute",
	"Unban"
]);

/**
 * An infraction a Punish step can issue.
 */
export type CustomCommandPunishment = z.infer<typeof CustomCommandPunishmentSchema>;

/**
 * Fields shared by every step.
 */
interface StepBase {
	/** Names the step's outputs as `steps.<id>.…`; null when nothing reads them. */
	readonly id: string | null;
}

/** Replies to the member who ran the command. */
export interface ReplyStep extends StepBase {
	readonly type: "Reply";
	readonly template: ResponseTemplate;
	readonly ephemeral: boolean | null;
}

/** Sends a message to a channel. */
export interface SendMessageStep extends StepBase {
	readonly type: "SendMessage";
	readonly channel: string;
	readonly template: ResponseTemplate;
}

/** Replies with an error message and stops. */
export interface FailStep extends StepBase {
	readonly type: "Fail";
	readonly template: ResponseTemplate;
}

/** Stops the command. */
export interface StopStep extends StepBase {
	readonly type: "Stop";
}

/** Stores an expression's value as `vars.<name>`. */
export interface SetVariableStep extends StepBase {
	readonly type: "SetVariable";
	readonly name: string;
	readonly value: string;
}

/** Runs one of two branches. */
export interface IfStep extends StepBase {
	readonly type: "If";
	readonly condition: string;
	readonly then: readonly CustomCommandStep[];
	readonly else: readonly CustomCommandStep[];
}

/** One case of a Switch step. */
export interface SwitchCase {
	readonly values: readonly (string | number | boolean)[];
	readonly steps: readonly CustomCommandStep[];
}

/** Runs the branch whose values match an expression. */
export interface SwitchStep extends StepBase {
	readonly type: "Switch";
	readonly value: string;
	readonly cases: readonly SwitchCase[];
	readonly default: readonly CustomCommandStep[];
}

/** Looks up a server member. */
export interface GetMemberStep extends StepBase {
	readonly type: "GetMember";
	readonly user: string;
}

/** Reads a member's infractions. */
export interface GetInfractionsStep extends StepBase {
	readonly type: "GetInfractions";
	readonly user: string;
	readonly limit: number;
	readonly actions: readonly string[];
	readonly include_inactive: boolean;
}

/** Issues an infraction through Repaint's moderation system. */
export interface PunishStep extends StepBase {
	readonly type: "Punish";
	readonly action: CustomCommandPunishment;
	readonly user: string;
	readonly reason: string;
	readonly duration: string;
	readonly respond: boolean;
	readonly on_error: "fail" | "continue";
}

/** Adds or removes roles. */
export interface RoleStep extends StepBase {
	readonly type: "AddRoles" | "RemoveRoles";
	readonly user: string;
	readonly roles: readonly string[];
	readonly on_error: "fail" | "continue";
}

/**
 * One step of a custom command.
 */
/** Sends a direct message to a member. */
export interface DirectMessageStep extends StepBase {
	readonly type: "DirectMessage";
	readonly user: string;
	readonly template: ResponseTemplate;
	readonly on_error: "fail" | "continue";
}

/** Deletes, pins, or unpins a message. */
export interface ManageMessageStep extends StepBase {
	readonly type: "ManageMessage";
	readonly action: "Delete" | "Pin" | "Unpin";
	readonly channel: string;
	readonly message: string;
	readonly on_error: "fail" | "continue";
}

/** Changes an infraction's reason or expiration. */
export interface UpdateInfractionStep extends StepBase {
	readonly type: "UpdateInfraction";
	readonly infraction: string;
	readonly reason: string;
	readonly duration: string;
	readonly on_error: "fail" | "continue";
}

/** Deletes an infraction, optionally undoing its punishment. */
export interface DeleteInfractionStep extends StepBase {
	readonly type: "DeleteInfraction";
	readonly infraction: string;
	readonly undo: boolean;
	readonly on_error: "fail" | "continue";
}

/** Changes or resets a member's nickname. */
export interface SetNicknameStep extends StepBase {
	readonly type: "SetNickname";
	readonly user: string;
	readonly nickname: string;
	readonly on_error: "fail" | "continue";
}

/** Times a member out without recording an infraction, or ends their timeout. */
export interface TimeoutStep extends StepBase {
	readonly type: "Timeout";
	readonly user: string;
	readonly duration: string;
	readonly on_error: "fail" | "continue";
}

/** Waits a few seconds before the next step. */
export interface WaitStep extends StepBase {
	readonly type: "Wait";
	readonly delay_ms: number;
}

/** One field of a form opened by a prompt choice. */
export interface PromptField {
	readonly name: string;
	readonly label: string;
	readonly style: "short" | "paragraph";
	readonly required: boolean;
	readonly placeholder: string;
	readonly min_length: number | null;
	readonly max_length: number | null;
}

/** One button of a prompt. */
export interface PromptChoice {
	readonly value: string;
	readonly label: string;
	readonly style: "Primary" | "Secondary" | "Success" | "Danger";
	readonly description: string;
	readonly disabled: string;
	readonly form: { readonly title: string; readonly fields: readonly PromptField[] } | null;
	readonly steps: readonly CustomCommandStep[];
}

/** Sends a message with buttons or a menu and continues with the branch of the choice made. */
export interface PromptStep extends StepBase {
	readonly type: "Prompt";
	readonly template: ResponseTemplate;
	readonly input: "buttons" | "menu";
	readonly placeholder: string;
	readonly min_choices: number;
	readonly max_choices: number;
	readonly choices: readonly PromptChoice[];
	readonly allowed: "executor" | "members_with_access" | "member";
	readonly allowed_user: string;
	readonly act_as: "presser" | "executor";
	readonly expires_after_ms: number;
	readonly ephemeral: boolean | null;
	readonly presses: "once" | "many";
	readonly columns: number;
	readonly in_place: boolean;
	readonly once_per_member: boolean;
	readonly expired: readonly CustomCommandStep[];
}

/** Edits a message Repaint sent. */
export interface EditMessageStep extends StepBase {
	readonly type: "EditMessage";
	readonly channel: string;
	readonly message: string;
	readonly template: ResponseTemplate;
	readonly on_error: "fail" | "continue";
}

/** Finds an entry in one of the server's tables, by key or at random. */
export interface LookupStep extends StepBase {
	readonly type: "Lookup";
	readonly table: string;
	readonly key: string;
	readonly random: boolean;
}

/** Where a stored value belongs. */
export type StoredValueScope = "server" | "member";

/** Stores a value for later runs, or adds to a stored number. */
export interface RememberStep extends StepBase {
	readonly type: "Remember";
	readonly scope: StoredValueScope;
	readonly user: string;
	readonly key: string;
	readonly value: string;
	readonly operation: "set" | "add";
}

/** Reads a stored value. */
export interface RecallStep extends StepBase {
	readonly type: "Recall";
	readonly scope: StoredValueScope;
	readonly user: string;
	readonly key: string;
}

/** Removes a stored value. */
export interface ForgetStep extends StepBase {
	readonly type: "Forget";
	readonly scope: StoredValueScope;
	readonly user: string;
	readonly key: string;
}

/** Runs steps later, while the command continues now. */
export interface ScheduleStep extends StepBase {
	readonly type: "Schedule";
	readonly delay: string;
	readonly steps: readonly CustomCommandStep[];
}

/** Repeats steps while a condition holds, up to a limit. */
export interface RepeatStep extends StepBase {
	readonly type: "Repeat";
	readonly condition: string;
	readonly limit: number;
	readonly steps: readonly CustomCommandStep[];
}

/** Ranks members by a value stored for each of them. */
export interface LeaderboardStep extends StepBase {
	readonly type: "Leaderboard";
	readonly key: string;
	readonly order: "highest" | "lowest";
	readonly limit: number;
}

/** Runs steps once for each item of a list, up to a limit. */
export interface ForEachStep extends StepBase {
	readonly type: "ForEach";
	readonly list: string;
	readonly as: string;
	readonly limit: number;
	readonly steps: readonly CustomCommandStep[];
}

export type CustomCommandStep =
	| ReplyStep
	| SendMessageStep
	| FailStep
	| StopStep
	| SetVariableStep
	| IfStep
	| SwitchStep
	| GetMemberStep
	| GetInfractionsStep
	| PunishStep
	| RoleStep
	| DirectMessageStep
	| ManageMessageStep
	| UpdateInfractionStep
	| DeleteInfractionStep
	| SetNicknameStep
	| TimeoutStep
	| WaitStep
	| PromptStep
	| EditMessageStep
	| LookupStep
	| RememberStep
	| RecallStep
	| ForgetStep
	| ScheduleStep
	| ForEachStep
	| RepeatStep
	| LeaderboardStep;

/**
 * The type name of a step.
 */
export type CustomCommandStepType = CustomCommandStep["type"];

/**
 * The step identifier shared by every step.
 */
const StepIdField = StepIdSchema.nullable().default(null);

/**
 * A nested list of steps.
 */
const StepListSchema: z.ZodType<CustomCommandStep[]> = z.lazy(() =>
	z.array(CustomCommandStepSchema)
);

/**
 * A message template, starting with a plain reply.
 */
const StepTemplateSchema = ResponseTemplateSchema.default({ content: "Done." });

/**
 * Where a stored value belongs: the server, or one member.
 */
const StoredValueScopeSchema = z.enum(["server", "member"]).default("member");

/**
 * The name a value is stored under, with `${variable}` interpolation.
 */
const StoredKeySchema = TextSchema.min(1, "Enter a key.").max(100);

/**
 * One step of a custom command.
 */
export const CustomCommandStepSchema: z.ZodType<CustomCommandStep> = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("Reply"),
		id: StepIdField,
		template: StepTemplateSchema,
		ephemeral: z.boolean().nullable().default(null)
	}),
	z.object({
		type: z.literal("SendMessage"),
		id: StepIdField,
		channel: ExpressionSchema,
		template: StepTemplateSchema
	}),
	z.object({
		type: z.literal("Fail"),
		id: StepIdField,
		template: ResponseTemplateSchema.default({ content: "This command can't run like that." })
	}),
	z.object({
		type: z.literal("Stop"),
		id: StepIdField
	}),
	z.object({
		type: z.literal("SetVariable"),
		id: StepIdField,
		name: StepIdSchema,
		value: ExpressionSchema
	}),
	z.object({
		type: z.literal("If"),
		id: StepIdField,
		condition: ExpressionSchema,
		// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
		then: StepListSchema.default([]),
		else: StepListSchema.default([])
	}),
	z.object({
		type: z.literal("Switch"),
		id: StepIdField,
		value: ExpressionSchema,
		cases: z
			.array(
				z.object({
					values: z
						.array(z.union([z.string(), z.number(), z.boolean()]))
						.min(1, "Add at least one value.")
						.max(25),
					steps: StepListSchema.default([])
				})
			)
			.min(1, "Add at least one case.")
			.max(25),
		default: StepListSchema.default([])
	}),
	z.object({
		type: z.literal("GetMember"),
		id: StepIdField,
		user: ExpressionSchema
	}),
	z.object({
		type: z.literal("GetInfractions"),
		id: StepIdField,
		user: ExpressionSchema,
		limit: z.number().int().min(1).max(25).default(10),
		actions: z
			.array(z.enum(["Warn", "Mute", "Kick", "Ban", "Unmute", "Unban"]))
			.max(6)
			.default([]),
		include_inactive: z.boolean().default(true)
	}),
	z.object({
		type: z.literal("Punish"),
		id: StepIdField,
		action: CustomCommandPunishmentSchema,
		user: ExpressionSchema,
		reason: TextSchema.default(""),
		duration: TextSchema.default(""),
		/** Whether success replies with the server's standard punishment message. */
		respond: z.boolean().default(false),
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.enum(["AddRoles", "RemoveRoles"]),
		id: StepIdField,
		user: ExpressionSchema,
		roles: z
			.array(z.string().regex(/^\d{17,20}$/))
			.min(1, "Choose at least one role.")
			.max(25),
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("DirectMessage"),
		id: StepIdField,
		user: ExpressionSchema,
		template: StepTemplateSchema,
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("ManageMessage"),
		id: StepIdField,
		action: z.enum(["Delete", "Pin", "Unpin"]),
		channel: ExpressionSchema.default("channel_id"),
		message: ExpressionSchema,
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("UpdateInfraction"),
		id: StepIdField,
		infraction: ExpressionSchema,
		reason: TextSchema.default(""),
		duration: TextSchema.default(""),
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("DeleteInfraction"),
		id: StepIdField,
		infraction: ExpressionSchema,
		undo: z.boolean().default(true),
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("SetNickname"),
		id: StepIdField,
		user: ExpressionSchema,
		nickname: TextSchema.default(""),
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("Timeout"),
		id: StepIdField,
		user: ExpressionSchema,
		duration: TextSchema.default(""),
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("Wait"),
		id: StepIdField,
		delay_ms: z.number().int().min(100).max(MaximumWait).default(1_000)
	}),
	z.object({
		type: z.literal("Prompt"),
		id: StepIdField,
		template: StepTemplateSchema,
		choices: z
			.array(
				z.object({
					value: z
						.string()
						.trim()
						.regex(
							/^[a-z0-9_]{1,32}$/,
							"Use 1–32 lowercase letters, numbers, and underscores."
						),
					label: z.string().trim().min(1).max(80),
					style: z
						.enum(["Primary", "Secondary", "Success", "Danger"])
						.default("Secondary"),
					/** The smaller text under the option, in a menu. */
					description: z.string().trim().max(100).default(""),
					/** A condition that greys the button out, such as a board square that's taken. Empty never does. */
					disabled: z.string().trim().max(1_000).default(""),
					form: z
						.object({
							title: z.string().trim().min(1).max(45),
							fields: z
								.array(
									z.object({
										name: ArgumentNameSchema,
										label: z.string().trim().min(1).max(45),
										style: z
											.enum(["short", "paragraph"])
											.default("short"),
										required: z.boolean().default(true),
										placeholder: z.string().max(100).default(""),
										min_length: z
											.number()
											.int()
											.min(0)
											.max(4_000)
											.nullable()
											.default(null),
										max_length: z
											.number()
											.int()
											.min(1)
											.max(4_000)
											.nullable()
											.default(null)
									})
								)
								.min(1, "Add at least one field.")
								.max(5)
						})
						.nullable()
						.default(null),
					steps: StepListSchema.default([])
				})
			)
			.min(1, "Add at least one button.")
			.max(25),
		/** Whether the choices are buttons or a dropdown menu. */
		input: z.enum(["buttons", "menu"]).default("buttons"),
		/** The menu's text before anything is chosen. */
		placeholder: z.string().trim().max(150).default(""),
		/** How many options a menu needs chosen. */
		min_choices: z.number().int().min(1).max(25).default(1),
		/** How many options a menu allows. More than one runs each chosen option's steps in order. */
		max_choices: z.number().int().min(1).max(25).default(1),
		allowed: z.enum(["executor", "members_with_access", "member"]).default("executor"),
		/** The only member who may press, when `allowed` is "member". */
		allowed_user: ExpressionSchema.default("executor_id"),
		/** Who the steps after a press act as: whoever pressed, or the member who ran it. */
		act_as: z.enum(["presser", "executor"]).default("presser"),
		expires_after_ms: z.number().int().min(60_000).max(86_400_000).default(600_000),
		ephemeral: z.boolean().nullable().default(null),
		/** Whether the first press ends the prompt, or every press runs its branch until it expires. */
		presses: z.enum(["once", "many"]).default("once"),
		/** How many buttons share a row, up to Discord's five. */
		columns: z.number().int().min(1).max(5).default(5),
		/** Whether each turn of a loop edits this prompt's message instead of sending a new one. */
		in_place: z.boolean().default(false),
		/** Whether each member can press only once, when presses are "many". */
		once_per_member: z.boolean().default(true),
		/** The steps that run when the prompt expires. */
		expired: StepListSchema.default([])
	}),
	z.object({
		type: z.literal("EditMessage"),
		id: StepIdField,
		channel: ExpressionSchema.default("channel_id"),
		message: ExpressionSchema,
		template: StepTemplateSchema,
		on_error: OnErrorSchema
	}),
	z.object({
		type: z.literal("Lookup"),
		id: StepIdField,
		table: StepIdSchema,
		key: TextSchema.default(""),
		random: z.boolean().default(false)
	}),
	z.object({
		type: z.literal("Remember"),
		id: StepIdField,
		scope: StoredValueScopeSchema,
		user: ExpressionSchema.default("executor_id"),
		key: StoredKeySchema,
		value: ExpressionSchema,
		operation: z.enum(["set", "add"]).default("set")
	}),
	z.object({
		type: z.literal("Recall"),
		id: StepIdField,
		scope: StoredValueScopeSchema,
		user: ExpressionSchema.default("executor_id"),
		key: StoredKeySchema
	}),
	z.object({
		type: z.literal("Forget"),
		id: StepIdField,
		scope: StoredValueScopeSchema,
		user: ExpressionSchema.default("executor_id"),
		key: StoredKeySchema
	}),
	z.object({
		type: z.literal("Schedule"),
		id: StepIdField,
		delay: z
			.string()
			.trim()
			.refine(value => {
				const duration = parseDuration(value);
				return (
					duration !== null && duration >= 60_000 && duration <= MaximumScheduleDelay
				);
			}, "Use a delay from 1 minute to 30 days."),
		steps: StepListSchema.default([])
	}),
	z.object({
		type: z.literal("Repeat"),
		id: StepIdField,
		condition: ExpressionSchema,
		limit: z.number().int().min(1).max(MaximumRepeats).default(10),
		steps: StepListSchema.default([])
	}),
	z.object({
		type: z.literal("Leaderboard"),
		id: StepIdField,
		key: StoredKeySchema,
		order: z.enum(["highest", "lowest"]).default("highest"),
		limit: z.number().int().min(1).max(25).default(10)
	}),
	z.object({
		type: z.literal("ForEach"),
		id: StepIdField,
		list: z.string().trim().min(1, "Choose a list."),
		as: StepIdSchema,
		limit: z.number().int().min(1).max(25).default(10),
		steps: StepListSchema.default([])
	})
]);

/**
 * Who a cooldown applies to.
 */
export const CustomCommandCooldownScopeSchema = z.enum(["user", "channel", "guild"]);

/**
 * The fields of a custom command, before validation across fields.
 */
export const CustomCommandObjectSchema = z.object({
	/** The command name, used as the slash command and the message command. */
	name: z
		.string()
		.trim()
		.regex(
			/^[a-z0-9]+(?:-[a-z0-9]+)*$/,
			"Use lowercase letters, numbers, and separating dashes."
		)
		.max(32),

	/** The description Discord shows. */
	description: z.string().trim().min(1).max(100).default("A custom command."),

	/** Whether the command can run. */
	enabled: z.boolean().default(true),

	/** Other names that run it as a message command. */
	aliases: z
		.array(
			z
				.string()
				.trim()
				.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
				.max(32)
		)
		.max(10)
		.default([]),

	/** Permissions the member running it must have. Slash commands also hide it without them. */
	permissions: z.array(CustomCommandPermissionSchema).max(12).default([]),

	/** Whether slash replies are only visible to the member; null follows the server setting. */
	ephemeral: z.boolean().nullable().default(null),

	/** The delay before the message that ran it is deleted, in milliseconds, or null to keep it. */
	delete_input_after: DeletionDelaySchema.nullable().default(null),

	/** The delay before its replies are deleted, in milliseconds, or null to keep them. */
	delete_output_after: DeletionDelaySchema.nullable().default(null),

	/** Replacements for the messages Repaint sends on its behalf; null keeps each default. */
	messages: z
		.object({
			/** The reply while the command is on cooldown. */
			cooldown: CustomCommandMessageSchema,

			/** The reply when a run stops unexpectedly. */
			failed: CustomCommandMessageSchema,

			/** The reply when a slash command finishes without replying. */
			done: CustomCommandMessageSchema,

			/** The reply when a member without the command's permissions runs it with a prefix. */
			denied: CustomCommandMessageSchema,

			/** The reply when someone presses a prompt's button after it expired. */
			expired: CustomCommandMessageSchema,

			/** The reply when someone who isn't allowed presses a prompt's button. */
			not_allowed: CustomCommandMessageSchema,

			/** The reply when a member presses a prompt they already pressed. */
			already_pressed: CustomCommandMessageSchema
		})
		.prefault({}),

	/** How often it can run, or null for no limit. */
	cooldown: z
		.object({
			/** Who the cooldown applies to. */
			scope: CustomCommandCooldownScopeSchema.default("user"),

			/** The wait between runs, such as "30s". */
			duration: z
				.string()
				.trim()
				.refine(value => {
					const duration = parseDuration(value);
					return duration !== null && duration >= 1_000 && duration <= 86_400_000;
				}, "Use a duration from 1 second to 1 day."),

			/** Roles whose members skip the cooldown, such as staff. */
			bypass_roles: z
				.array(z.string().regex(/^\d{17,20}$/))
				.max(25)
				.default([])
		})
		.nullable()
		.default(null),

	/** The typed arguments, required ones first. */
	arguments: z.array(CustomCommandArgumentSchema).max(25).default([]),

	/** What the command does, in order. */
	steps: z.array(CustomCommandStepSchema).max(MaximumCustomCommandSteps).default([])
});

/**
 * A custom command.
 */
export type CustomCommand = z.infer<typeof CustomCommandObjectSchema>;

/**
 * Validates one argument's own fields.
 */
function validateArgument(
	argument: {
		type: CustomCommandArgumentType;
		required: boolean;
		flag: boolean;
		short: string | null;
		min: number | null;
		max: number | null;
		choices: { name: string; value: string }[];
		default: string | number | boolean | null;
		autocomplete: string | null;
	},
	context: z.RefinementCtx
): void {
	const issue = (message: string, path: string): void =>
		context.addIssue({ code: "custom", message, path: [path] });

	if (argument.autocomplete !== null && !["string", "text"].includes(argument.type))
		issue("Only text arguments can suggest values.", "autocomplete");

	if (argument.type === "choice" && argument.choices.length === 0)
		issue("Add at least one choice.", "choices");
	if (argument.type !== "choice" && argument.choices.length > 0)
		issue("Only choice arguments have choices.", "choices");

	if (argument.short !== null && !argument.flag)
		issue("Only named arguments have a short name.", "short");
	if (argument.type === "text" && argument.flag)
		issue("A rest-of-message argument can't be named.", "flag");

	const hasRange = ["integer", "number", "string", "text"].includes(argument.type);
	if (!hasRange && (argument.min !== null || argument.max !== null))
		issue("Only numbers and text have limits.", "min");
	if (argument.min !== null && argument.max !== null && argument.min > argument.max)
		issue("The minimum can't be above the maximum.", "max");

	if (argument.default === null) return;
	if (argument.required) {
		issue("Required arguments can't have a default.", "default");
		return;
	}

	if (!isValidDefault(argument))
		issue("This default doesn't match the argument's type.", "default");
}

/**
 * Checks that an argument's default value fits its type and choices.
 */
function isValidDefault(argument: {
	type: CustomCommandArgumentType;
	choices: { value: string }[];
	default: string | number | boolean | null;
}): boolean {
	const value = argument.default;

	switch (argument.type) {
		case "boolean":
			return typeof value === "boolean";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "number":
			return typeof value === "number";
		case "choice":
			return argument.choices.some(choice => choice.value === value);
		case "duration":
			return (
				typeof value === "string" &&
				(PermanentExpirationRegex.test(value) || (parseDuration(value) ?? 0) > 0)
			);
		case "string":
		case "text":
			return typeof value === "string";
		default:
			return false;
	}
}

/**
 * Lists a step's nested step lists with their paths relative to the step, such as
 * `["then"]` or `["choices", 0, "steps"]`.
 *
 * @param step The step.
 * @returns Each nested list and its relative path.
 */
export function nestedStepLists(
	step: CustomCommandStep
): [readonly (string | number)[], readonly CustomCommandStep[]][] {
	switch (step.type) {
		case "If":
			return [
				[["then"], step.then],
				[["else"], step.else]
			];
		case "Switch":
			return [
				...step.cases.map(
					(entry, index) =>
						[["cases", index, "steps"], entry.steps] as [
							readonly (string | number)[],
							readonly CustomCommandStep[]
						]
				),
				[["default"], step.default]
			];
		case "Prompt":
			return [
				...step.choices.map(
					(choice, index) =>
						[["choices", index, "steps"], choice.steps] as [
							readonly (string | number)[],
							readonly CustomCommandStep[]
						]
				),
				[["expired"], step.expired]
			];
		case "Schedule":
		case "ForEach":
		case "Repeat":
			return [[["steps"], step.steps]];
		default:
			return [];
	}
}
