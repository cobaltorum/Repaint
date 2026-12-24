import { z } from "zod";

import { AutomodMessageVariableDefinitions, ResponseTemplateSchema } from "@repaint/responses";
import { MaximumMuteDuration, MinimumMuteDuration, parseDuration } from "@repaint/utils";

import {
	createMessageSettings,
	hasUniqueActionTypes,
	OptionalRoleListSchema,
	RoleListSchema,
	validateMessageTargets
} from "../Actions.js";
import { DisguiseSwitches } from "../Disguises.js";
import { DictionaryReferencesSchema } from "../dictionaries/Dictionaries.js";
import { limitCeiling } from "../Tiers.js";

const SnowflakeSchema = z.string().regex(/^\d{17,20}$/);

/** The largest number of rules retained by one guild configuration. */
const MaximumRuleCount = limitCeiling("automod_rules");

/** The largest number of name rules retained by one guild configuration. */
const MaximumNameRuleCount = limitCeiling("automod_name_rules");

/** The largest number of triggers retained by one guild configuration. */
const MaximumTriggerCount = 100;

/** The largest number of stateful spam triggers retained by one guild. */
const MaximumStatefulTriggerCount = 8;

const AutomodIdentifierSchema = z
	.string()
	.trim()
	.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

const PositiveDurationSchema = z
	.string()
	.trim()
	.min(1)
	.refine(value => {
		const duration = parseDuration(value);

		return duration !== null && duration > 0;
	}, "Provide a positive duration.");

const MuteDurationSchema = PositiveDurationSchema.refine(value => {
	const duration = parseDuration(value);

	return duration !== null && duration >= MinimumMuteDuration && duration <= MaximumMuteDuration;
}, "Mute durations must be between 1 minute and 28 days.");

/**
 * Channel, role, and user constraints applied before a rule is inspected.
 */
export const AutomodScopeSchema = z.object({
	/**
	 * Channels or categories in which the rule may run.
	 */
	include_channels: z.array(SnowflakeSchema).default([]),

	/**
	 * Channels or categories in which the rule must not run.
	 */
	exclude_channels: z.array(SnowflakeSchema).default([]),

	/**
	 * Roles of which at least one must be held when the list is not empty.
	 */
	include_roles: z.array(SnowflakeSchema).default([]),

	/**
	 * Roles that exempt a member from the rule.
	 */
	exclude_roles: z.array(SnowflakeSchema).default([]),

	/**
	 * Users to which the rule is limited when the list is not empty.
	 */
	include_users: z.array(SnowflakeSchema).default([]),

	/**
	 * Users that are exempt from the rule.
	 */
	exclude_users: z.array(SnowflakeSchema).default([])
});

/**
 * A content trigger that matches configured words or phrases.
 */
const WordTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("Words"),

	/**
	 * The dictionaries of words or phrases that cause the trigger to match.
	 */
	word_dictionaries: DictionaryReferencesSchema.min(1),

	/**
	 * How configured words are compared with message content.
	 */
	match: z.enum(["Contains", "Exact", "WholeWord"]).default("Contains"),

	/**
	 * Whether matching preserves letter casing.
	 */
	case_sensitive: z.boolean().default(false),

	/**
	 * Whether content and words are normalized with Unicode NFKC.
	 */
	normalize: z.boolean().default(true),

	...DisguiseSwitches
});

/**
 * A content trigger backed by Repaint's linear-time Rust regex engine.
 */
const RegexTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("Regex"),

	/**
	 * The dictionaries of regular expressions, of which at least one must match.
	 */
	pattern_dictionaries: DictionaryReferencesSchema.min(1),

	/**
	 * Whether expressions preserve letter casing.
	 */
	case_sensitive: z.boolean().default(false),

	/**
	 * Whether message content is normalized with Unicode NFKC.
	 */
	normalize: z.boolean().default(true),

	...DisguiseSwitches
});

/**
 * A URL trigger using an allowlist or blocklist of domains.
 */
const LinkTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("Links"),

	/**
	 * Whether listed domains are accepted or rejected.
	 */
	mode: z.enum(["Allow", "Block"]).default("Block"),

	/**
	 * The dictionaries of domains the allowlist or blocklist uses.
	 */
	domain_dictionaries: DictionaryReferencesSchema.min(1),

	/**
	 * Whether a listed domain also matches all of its subdomains.
	 */
	include_subdomains: z.boolean().default(true)
});

/**
 * A trigger that limits mentions in one message.
 */
const MentionTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("Mentions"),

	/**
	 * The largest accepted mention count.
	 */
	maximum: z.number().int().nonnegative().max(100),

	/**
	 * Whether role mentions contribute to the count.
	 */
	count_roles: z.boolean().default(true),

	/**
	 * Whether an everyone or here mention contributes to the count.
	 */
	count_everyone: z.boolean().default(true),

	/**
	 * Whether repeated mentions of the same user are counted separately.
	 */
	count_duplicates: z.boolean().default(false)
});

/**
 * A trigger that limits messages sent by one member in a sliding window.
 */
const MessageSpamTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("MessageSpam"),

	/**
	 * The number of messages required to match.
	 */
	amount: z.number().int().min(2).max(100),

	/**
	 * The sliding window duration in milliseconds.
	 */
	within_ms: z.number().int().positive().max(3_600_000)
});

/**
 * A trigger that limits identical messages sent by one member in a sliding window.
 */
const DuplicateSpamTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("DuplicateSpam"),

	/**
	 * The number of identical messages required to match.
	 */
	amount: z.number().int().min(2).max(100),

	/**
	 * The sliding window duration in milliseconds.
	 */
	within_ms: z.number().int().positive().max(3_600_000),

	/**
	 * Whether duplicate comparison preserves letter casing.
	 */
	case_sensitive: z.boolean().default(false)
});

/**
 * A trigger that limits attachments sent by one member in a sliding window.
 */
const AttachmentSpamTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("AttachmentSpam"),

	/**
	 * The number of attachments required to match.
	 */
	amount: z.number().int().positive().max(100),

	/**
	 * The sliding window duration in milliseconds.
	 */
	within_ms: z.number().int().positive().max(3_600_000)
});

/**
 * A trigger that limits uppercase text.
 */
const CapsTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("Caps"),

	/**
	 * The minimum uppercase percentage required to match.
	 */
	percentage: z.number().min(1).max(100),

	/**
	 * The number of letters required before the percentage is checked.
	 */
	minimum_characters: z.number().int().positive().max(10_000).default(10)
});

/**
 * A trigger that limits message length.
 */
const MessageLengthTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("MessageLength"),

	/**
	 * The largest accepted number of Unicode characters.
	 */
	maximum: z.number().int().nonnegative().max(100_000)
});

/**
 * A trigger that enforces the content accepted by a special-purpose channel.
 */
const ContentTriggerSchema = z.object({
	/**
	 * Trigger discriminator.
	 */
	type: z.literal("Content"),

	/**
	 * The content kinds accepted by the channel.
	 */
	allow: z.array(z.enum(["Text", "Links", "Attachments", "Embeds"])).min(1)
});

/**
 * A supported automod trigger.
 */
export const AutomodTriggerSchema = z.discriminatedUnion("type", [
	WordTriggerSchema,
	RegexTriggerSchema,
	LinkTriggerSchema,
	MentionTriggerSchema,
	MessageSpamTriggerSchema,
	DuplicateSpamTriggerSchema,
	AttachmentSpamTriggerSchema,
	CapsTriggerSchema,
	MessageLengthTriggerSchema,
	ContentTriggerSchema
]);

/**
 * A reusable message authored for automod actions.
 */
export const AutomodMessageSchema = z.object({
	/**
	 * The stable identifier referenced by automod actions.
	 */
	id: AutomodIdentifierSchema,

	/**
	 * The response template rendered when the message is delivered.
	 */
	template: ResponseTemplateSchema
});

/**
 * The reason stored with an automod infraction.
 */
const InfractionReasonSchema = z.string().trim().min(1).max(1_024);

/**
 * Builds the action that issues any combination of infractions in the order warn, mute, kick, ban.
 *
 * @param entry Fields added to each infraction, such as threshold-only overrides.
 * @returns The action schema.
 */
export function createInfractionsActionSchema<Entry extends z.ZodRawShape>(entry: Entry) {
	return z
		.object({
			/**
			 * Creates one infraction per enabled entry.
			 */
			type: z.literal("CreateInfractions"),

			/**
			 * A warning, or null to skip it.
			 */
			warn: z
				.object({
					/**
					 * The reason stored with the infraction.
					 */
					reason: InfractionReasonSchema,

					/**
					 * The warning expiration duration, or null for no expiration.
					 */
					duration: PositiveDurationSchema.nullable().default(null),

					/**
					 * Whether to message the member about it, or null to follow the server's punishment
					 * notification setting.
					 */
					notify_target: z.boolean().nullable().default(null),

					...entry
				})
				.nullable()
				.default(null),

			/**
			 * A mute that times the member out, or null to skip it.
			 */
			mute: z
				.object({
					/**
					 * The reason stored with the infraction.
					 */
					reason: InfractionReasonSchema,

					/**
					 * The timeout duration from one minute through 28 days.
					 */
					duration: MuteDurationSchema,

					/**
					 * Whether to message the member about it, or null to follow the server's punishment
					 * notification setting.
					 */
					notify_target: z.boolean().nullable().default(null),

					...entry
				})
				.nullable()
				.default(null),

			/**
			 * A kick that removes the member, or null to skip it.
			 */
			kick: z
				.object({
					/**
					 * The reason stored with the infraction.
					 */
					reason: InfractionReasonSchema,

					/**
					 * Whether to message the member about it, or null to follow the server's punishment
					 * notification setting.
					 */
					notify_target: z.boolean().nullable().default(null),

					...entry
				})
				.nullable()
				.default(null),

			/**
			 * A ban, or null to skip it.
			 */
			ban: z
				.object({
					/**
					 * The reason stored with the infraction.
					 */
					reason: InfractionReasonSchema,

					/**
					 * The temporary-ban duration, or null for a permanent ban.
					 */
					duration: PositiveDurationSchema.nullable().default(null),

					/**
					 * The number of seconds of message history Discord should remove.
					 */
					delete_message_seconds: z.number().int().min(0).max(604_800).default(0),

					/**
					 * Whether to message the member about it, or null to follow the server's punishment
					 * notification setting.
					 */
					notify_target: z.boolean().nullable().default(null),

					...entry
				})
				.nullable()
				.default(null)
		})
		.superRefine((action, context) => {
			const hasInfraction = [action.warn, action.mute, action.kick, action.ban].some(
				entry => entry !== null
			);

			if (!hasInfraction) {
				context.addIssue({
					code: "custom",
					message: "Enable at least one infraction."
				});
			}

			if (action.kick && action.ban) {
				context.addIssue({
					code: "custom",
					message: "Kick and Ban cannot both be enabled.",
					path: ["ban"]
				});
			}
		});
}

/**
 * Issues any combination of infractions in the order warn, mute, kick, ban.
 */
const CreateInfractionsActionSchema = createInfractionsActionSchema({});

/**
 * Sends a configured automod message through the alert webhook.
 */
const AlertActionSchema = z.object({
	/**
	 * Action discriminator.
	 */
	type: z.literal("Alert"),

	/**
	 * The configured automod message to render.
	 */
	message_id: AutomodIdentifierSchema
});

/**
 * Sends a configured automod message to the member in a direct message.
 */
const DirectMessageActionSchema = z.object({
	/**
	 * Action discriminator.
	 */
	type: z.literal("DirectMessage"),

	/**
	 * The configured automod message to render.
	 */
	message_id: AutomodIdentifierSchema
});

/**
 * Adds the selected roles without replacing existing roles.
 */
const AddRolesActionSchema = z.object({
	/**
	 * Action discriminator.
	 */
	type: z.literal("AddRoles"),

	/**
	 * The roles added to the matched member.
	 */
	roles: RoleListSchema
});

/**
 * Removes only the selected roles.
 */
const RemoveRolesActionSchema = z.object({
	/**
	 * Action discriminator.
	 */
	type: z.literal("RemoveRoles"),

	/**
	 * The roles removed from the matched member.
	 */
	roles: RoleListSchema
});

/**
 * Replaces the member's editable roles while retaining managed or higher roles.
 */
const SetRolesActionSchema = z.object({
	/**
	 * Action discriminator.
	 */
	type: z.literal("SetRoles"),

	/**
	 * The replacement roles; an empty list removes all editable roles.
	 */
	roles: OptionalRoleListSchema
});

/**
 * Actions shared by advanced rules and native rule follow-ups.
 */
const AutomodFollowUpActions = [
	z
		.object({
			/**
			 * Renders a configured automod message in a channel.
			 */
			type: z.literal("CreateMessage"),

			/**
			 * The configured automod message to render.
			 */
			message_id: AutomodIdentifierSchema,

			...createMessageSettings("${message_channel_id}")
		})
		.superRefine((action, context) =>
			validateMessageTargets({
				action,
				variables: AutomodMessageVariableDefinitions,
				path: [],
				context
			})
		),
	AlertActionSchema,
	DirectMessageActionSchema,
	CreateInfractionsActionSchema,
	AddRolesActionSchema,
	RemoveRolesActionSchema,
	SetRolesActionSchema
] as const;

/**
 * Actions available to advanced rules, including source-message deletion.
 */
export const AutomodActionSchema = z.discriminatedUnion("type", [
	z.object({
		/**
		 * Deletes the source message.
		 */
		type: z.literal("Delete")
	}),
	...AutomodFollowUpActions
]);

/**
 * Follow-up actions for a Discord rule. Blocked content has no message to delete.
 */
export const NativeAutomodActionSchema = z.discriminatedUnion("type", AutomodFollowUpActions);

/**
 * One Discord automod rule mapped to Repaint's ordered follow-up actions.
 */
export const NativeAutomodRuleSchema = z.object({
	/**
	 * The Discord rule selected in the dashboard.
	 */
	rule_id: SnowflakeSchema,

	/**
	 * The rule's display name retained for logs and response variables.
	 */
	name: z.string().trim().min(1).max(100),

	/**
	 * Whether Repaint executes this rule's follow-up actions.
	 */
	enabled: z.boolean().default(true),

	/**
	 * The Discord action that starts this mapping, avoiding one run per native action.
	 */
	execution_action: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).default(1),

	/**
	 * The minimum delay between follow-up executions for this rule and member.
	 */
	cooldown_ms: z.number().int().min(0).max(86_400_000).default(1_000),

	/**
	 * Ordered punishments, role changes, and customizable messages.
	 */
	actions: z
		.array(NativeAutomodActionSchema)
		.min(1)
		.max(10)
		.refine(
			hasUniqueActionTypes,
			"Only Create Message and Alert actions can be added more than once."
		)
});

/**
 * A validated native rule mapping.
 */
export type NativeAutomodRule = z.infer<typeof NativeAutomodRuleSchema>;

/**
 * One named, ordered automod rule.
 */
export const AutomodRuleSchema = z.object({
	/**
	 * A stable identifier used by configuration and response variables.
	 */
	id: AutomodIdentifierSchema,

	/**
	 * The dashboard-facing rule name.
	 */
	name: z.string().trim().min(1).max(100),

	/**
	 * Whether the rule is compiled and inspected.
	 */
	enabled: z.boolean().default(true),

	/**
	 * The rule's order relative to other rules.
	 */
	priority: z.number().int().default(0),

	/**
	 * Whether any or every configured trigger must match.
	 */
	match: z.enum(["Any", "All"]).default("Any"),

	/**
	 * Whether a match prevents lower-priority rules from being inspected.
	 */
	stop_processing: z.boolean().default(true),

	/**
	 * Whether webhook-authored messages are inspected.
	 */
	affects_webhooks: z.boolean().default(false),

	/**
	 * Whether members with the Administrator permission are inspected.
	 */
	affects_administrators: z.boolean().default(false),

	/**
	 * The per-member delay between matches in milliseconds.
	 */
	cooldown_ms: z.number().int().nonnegative().max(86_400_000).default(0),

	/**
	 * Channel, role, and member constraints for the rule.
	 */
	scope: AutomodScopeSchema.prefault({}),

	/**
	 * The conditions inspected by the rule.
	 */
	triggers: z.array(AutomodTriggerSchema).min(1).max(10),

	/**
	 * The actions executed in their configured order.
	 */
	actions: z
		.array(AutomodActionSchema)
		.min(1)
		.max(10)
		.refine(
			hasUniqueActionTypes,
			"Only Create Message and Alert actions can be added more than once."
		)
});

/**
 * Role and member constraints for a name rule. Names don't belong to a channel.
 */
export const AutomodNameScopeSchema = AutomodScopeSchema.omit({
	include_channels: true,
	exclude_channels: true
});

/**
 * A trigger a member's name can be checked against.
 */
export const AutomodNameTriggerSchema = z.discriminatedUnion("type", [
	WordTriggerSchema,
	RegexTriggerSchema
]);

/**
 * Actions a name rule can take. A name has no message to delete or reply to, so it can be
 * replaced with a neutral one instead.
 */
export const AutomodNameActionSchema = z.discriminatedUnion("type", [
	z.object({
		/**
		 * Replaces the member's name with a neutral one.
		 */
		type: z.literal("Rename")
	}),
	DirectMessageActionSchema,
	AlertActionSchema,
	CreateInfractionsActionSchema,
	AddRolesActionSchema,
	RemoveRolesActionSchema,
	SetRolesActionSchema
]);

/**
 * One named rule that checks member names when members join or change them.
 */
export const AutomodNameRuleSchema = z.object({
	/**
	 * A stable identifier used by configuration and response variables.
	 */
	id: AutomodIdentifierSchema,

	/**
	 * The dashboard-facing rule name.
	 */
	name: z.string().trim().min(1).max(100),

	/**
	 * Whether the rule checks names.
	 */
	enabled: z.boolean().default(true),

	/**
	 * The rule's order relative to other name rules.
	 */
	priority: z.number().int().default(0),

	/**
	 * Whether any or every configured trigger must match.
	 */
	match: z.enum(["Any", "All"]).default("Any"),

	/**
	 * Whether a match prevents lower-priority name rules from being checked.
	 */
	stop_processing: z.boolean().default(true),

	/**
	 * Whether members with the Administrator permission are checked.
	 */
	affects_administrators: z.boolean().default(false),

	/**
	 * Role and member constraints for the rule.
	 */
	scope: AutomodNameScopeSchema.prefault({}),

	/**
	 * The conditions a name is checked against.
	 */
	triggers: z.array(AutomodNameTriggerSchema).min(1).max(10),

	/**
	 * The actions executed in their configured order.
	 */
	actions: z
		.array(AutomodNameActionSchema)
		.min(1)
		.max(10)
		.refine(hasUniqueActionTypes, "Only Alert actions can be added more than once.")
});

/**
 * Guild-wide automod configuration.
 */
export const AutomodConfigSchema = z
	.object({
		/**
		 * Whether automod is enabled for the guild.
		 */
		enabled: z.boolean().default(true),

		/**
		 * Reusable messages referenced by CreateMessage and Alert actions.
		 */
		messages: z.array(AutomodMessageSchema).max(limitCeiling("automod_messages")).default([]),

		/**
		 * The guild's named automod rules.
		 */
		rules: z.array(AutomodRuleSchema).max(MaximumRuleCount).default([]),

		/**
		 * Follow-up actions for rules that Discord evaluates before sending content.
		 */
		native_rules: z.array(NativeAutomodRuleSchema).max(50).default([]),

		/**
		 * Rules that check member names when members join or change them.
		 */
		name_rules: z.array(AutomodNameRuleSchema).max(MaximumNameRuleCount).default([]),

		/**
		 * Whether symbols at the start of member names, which sort them to the top of the member
		 * list, are removed when members join or change their names.
		 */
		dehoist_names: z.boolean().default(false),

		/**
		 * Roles whose members' names never have leading symbols removed.
		 */
		dehoist_exempt_roles: z.array(SnowflakeSchema).max(25).default([])
	})
	.superRefine((automod, context) => {
		const messageIds = new Set<string>();
		let triggerCount = 0;
		let statefulTriggerCount = 0;

		for (let index = 0; index < automod.messages.length; index++) {
			const id = automod.messages[index]!.id;

			if (messageIds.has(id)) {
				context.addIssue({
					code: "custom",
					message: `Duplicate automod message ID "${id}".`,
					path: ["messages", index, "id"]
				});
			}

			messageIds.add(id);
		}

		const ruleIds = new Set<string>();

		/** Counts a rule's triggers toward the shared budgets. Lists are checked on save. */
		const checkTriggers = (triggers: readonly AutomodTrigger[]) => {
			triggerCount += triggers.length;

			for (const trigger of triggers) {
				if (
					trigger.type === "MessageSpam" ||
					trigger.type === "DuplicateSpam" ||
					trigger.type === "AttachmentSpam"
				) {
					statefulTriggerCount++;
				}
			}
		};

		/** Checks that every message an action sends exists. */
		const checkMessages = (
			list: "rules" | "native_rules" | "name_rules",
			index: number,
			actions: readonly { type: string; message_id?: string }[]
		) => {
			for (let actionIndex = 0; actionIndex < actions.length; actionIndex++) {
				const action = actions[actionIndex]!;
				if (action.message_id === undefined || messageIds.has(action.message_id))
					continue;

				context.addIssue({
					code: "custom",
					message: `Unknown automod message ID "${action.message_id}".`,
					path: [list, index, "actions", actionIndex, "message_id"]
				});
			}
		};

		for (const list of ["rules", "name_rules"] as const) {
			for (let index = 0; index < automod[list].length; index++) {
				const rule = automod[list][index]!;

				if (ruleIds.has(rule.id)) {
					context.addIssue({
						code: "custom",
						message: `Duplicate automod rule ID "${rule.id}".`,
						path: [list, index, "id"]
					});
				}

				ruleIds.add(rule.id);
				checkTriggers(rule.triggers);
				checkMessages(list, index, rule.actions);
			}
		}

		const nativeIds = new Set<string>();

		for (const [index, rule] of automod.native_rules.entries()) {
			if (nativeIds.has(rule.rule_id))
				context.addIssue({
					code: "custom",
					message: "Each Discord rule may only have one mapping.",
					path: ["native_rules", index, "rule_id"]
				});
			nativeIds.add(rule.rule_id);

			checkMessages("native_rules", index, rule.actions);
		}

		if (triggerCount > MaximumTriggerCount) {
			context.addIssue({
				code: "custom",
				message: `Automod may contain at most ${MaximumTriggerCount} triggers.`,
				path: ["rules"]
			});
		}

		if (statefulTriggerCount > MaximumStatefulTriggerCount) {
			context.addIssue({
				code: "custom",
				message: `Automod may contain at most ${MaximumStatefulTriggerCount} stateful spam triggers.`,
				path: ["rules"]
			});
		}
	});

/**
 * A complete guild automod configuration.
 */
export type AutomodConfig = z.infer<typeof AutomodConfigSchema>;

/**
 * One validated automod rule.
 */
export type AutomodRule = z.infer<typeof AutomodRuleSchema>;

/**
 * One validated reusable automod message.
 */
export type AutomodMessage = z.infer<typeof AutomodMessageSchema>;

/**
 * One validated automod trigger.
 */
export type AutomodTrigger = z.infer<typeof AutomodTriggerSchema>;

/**
 * One validated automod action.
 */
export type AutomodAction = z.infer<typeof AutomodActionSchema>;

/**
 * One validated name rule.
 */
export type AutomodNameRule = z.infer<typeof AutomodNameRuleSchema>;

/**
 * One validated name rule action.
 */
export type AutomodNameAction = z.infer<typeof AutomodNameActionSchema>;
