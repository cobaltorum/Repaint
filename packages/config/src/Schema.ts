import { LoggingConfigSchema, migrateLogChannels } from "./Logging.js";
import { InfractionActionsConfigSchema } from "./InfractionActions.js";
import { InfractionAction } from "@repaint/database";
import {
	RESPONSE_DEFINITIONS,
	ResponseTemplateSchema,
	isGuildResponseKey,
	type GuildResponseKey,
	type ResponseKey
} from "@repaint/responses";
import {
	MaximumMuteDuration,
	MinimumMuteDuration,
	PermanentExpirationRegex,
	parseDuration
} from "@repaint/utils";
import { z } from "zod";

import { DeletionDelaySchema, MaximumTimerDelay } from "./Actions.js";
import { DisguiseSwitches } from "./Disguises.js";
import { DetectionConfigSchema, PluginAppIdSchema } from "./detection/Settings.js";
import { ReportBlockSchema } from "./ReportBlocks.js";
import { DictionariesSchema, DictionaryReferencesSchema } from "./dictionaries/Dictionaries.js";
import { migrateConfigDictionaries } from "./dictionaries/Migration.js";
import { migrateFlowLevels } from "./detection/Migration.js";
import { maximumTierLimit } from "./Tiers.js";
import { AutomodConfigSchema } from "./automod/Schema.js";
import { DashboardConfigSchema } from "./Dashboard.js";
import { BuiltInCommandDefinitions, commandMenu } from "./Commands.js";
import {
	analyzeCustomCommand,
	createPunishmentPreset,
	nestedStepLists,
	StepIdSchema,
	type CustomCommand,
	type CustomCommandStep,
	CustomCommandObjectSchema,
	MaximumCustomCommands,
	type CustomCommandPunishment
} from "./custom-commands/index.js";

/** A positive duration that can be represented by a Node.js timer. */
const IntervalDurationSchema = z
	.string()
	.trim()
	.transform((value, context) => {
		const duration = parseDuration(value);

		if (duration === null || duration <= 0 || duration > MaximumTimerDelay) {
			context.addIssue({
				code: "custom",
				message: "Provide a positive duration supported by Node.js timers."
			});

			return z.NEVER;
		}

		return duration;
	});

export const GlobalConfigSchema = z.object({
	database: z.object({
		bot_errors: z
			.object({
				/**
				 * The delay between cleanup jobs for the bot's 14-day error history.
				 */
				cleanup_interval: IntervalDurationSchema
			})
			.prefault({ cleanup_interval: "1h" }),
		messages: z.object({
			/** The time-to-live for messages in the message store. */
			ttl: z.number().min(0),
			/**
			 * The delay between message storage checks, which run cleanup rules and record full
			 * guilds for the servers that received messages since the last check.
			 */
			insert_interval: IntervalDurationSchema,
			/** The delay between expired message deletion jobs. */
			delete_interval: IntervalDurationSchema
		}),
		infractions: z.object({
			/** The delay between automatic infraction removal jobs. */
			removal_job_interval: IntervalDurationSchema
		}),
		transcripts: z
			.object({
				/** The delay between expired transcript cleanup jobs. */
				cleanup_interval: IntervalDurationSchema
			})
			.prefault({ cleanup_interval: "1h" }),
		reports: z
			.object({
				/** The delay between automatic report expiration jobs. */
				expiration_job_interval: IntervalDurationSchema
			})
			.prefault({ expiration_job_interval: "5m" })
	}),

	/** The Plugin API. */
	plugins: z
		.object({
			/** The apps servers may connect by name, which no server can claim to be. */
			apps: z
				.array(
					z.object({
						id: PluginAppIdSchema.refine(
							id => !id.startsWith("own."),
							"own. marks a server's own app."
						),
						name: z.string().trim().min(1).max(40)
					})
				)
				.max(100)
				.refine(
					apps => new Set(apps.map(app => app.id)).size === apps.length,
					"Register each app once."
				)
				.default([]),

			/** How long a kind's older version is still accepted after a newer one, in days. */
			version_grace_days: z.number().int().min(1).max(365).default(90)
		})
		.prefault({}),

	/** How this instance runs AI Auto Moderation. Every setting has a default. */
	detection: z
		.object({
			jev: z
				.object({
					/** The Jev model content is scored with. The SDK's default when not set. */
					model: z.string().trim().min(1).optional(),

					/** The timeout for one Jev request attempt. */
					timeout: IntervalDurationSchema.prefault("10s"),

					/** The most scans each bot process runs at once, across all servers. */
					max_concurrency: z.number().int().positive().max(256).default(16),

					/** The Jev account's request limit, shared by all servers and workers. */
					requests_per_minute: z.number().int().positive().default(1_200),

					/** The most characters of blocked terms one Filter bypass check holds. */
					bypass_characters: z.number().int().min(200).max(20_000).default(2_000),

					/** Whether Jev is sent images. Turn it off for gateways that refuse them. */
					images: z.boolean().default(true)
				})
				.prefault({}),

			/**
			 * How the media service reads media for scanning. Media is only read in servers with
			 * an age-restricted alert channel.
			 */
			media: z
				.object({
					/** The largest download, in bytes. */
					max_bytes: z
						.number()
						.int()
						.positive()
						.max(100 * 1024 * 1024)
						.default(25 * 1024 * 1024),

					/** The most media items read from one message, besides custom emojis. */
					max_items: z.number().int().min(1).max(10).default(4),

					/** The most frames from one animation or video. */
					max_frames: z.number().int().min(1).max(16).default(3),

					/** The most frames one scan sends. */
					max_frames_per_scan: z.number().int().min(1).max(16).default(8),

					/** The longest edge of a frame, in pixels. Text in smaller frames is hard to read. */
					max_edge: z.number().int().min(128).max(2_048).default(1_024),

					/** How long downloading, and decoding, one item may each take. */
					timeout: IntervalDurationSchema.prefault("20s")
				})
				.prefault({}),
			queue: z
				.object({
					/** How long a message may wait to be scanned before it's given up on. */
					max_wait: IntervalDurationSchema.prefault("2m"),

					/** How many waiting messages make a server shed load through OpenAI. */
					gate_depth: z.number().int().positive().default(25),

					/** How long a server keeps shedding load after the pressure ends. */
					gate_cooldown: IntervalDurationSchema.prefault("2m")
				})
				.prefault({}),

			/**
			 * The answers kept for servers that reuse them on reposted media, in each bot
			 * process's memory.
			 */
			reuse: z
				.object({
					/** How long an answer is reused after it was given. */
					lifetime: IntervalDurationSchema.prefault("1h"),

					/** The most answers kept, across all servers. */
					max_entries: z.number().int().min(1).max(100_000).default(5_000)
				})
				.prefault({}),

			/**
			 * Whether members' custom statuses can be read. On, the gateway asks Discord for
			 * presences, which needs the privileged presence intent.
			 */
			statuses: z.boolean().default(false),

			/** Sampling OpenAI's scores to tell whether a channel is turning hostile. */
			sentiment: z
				.object({
					/**
					 * The most such requests a minute, across all servers and bot processes. At
					 * 0 nothing is sampled.
					 */
					requests_per_minute: z.number().int().min(0).default(120)
				})
				.prefault({})
		})
		.prefault({})
});

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

/** Infraction actions that can be applied automatically by a threshold. */
const AutomaticPunishmentActionSchema = z.enum([
	InfractionAction.Warn,
	InfractionAction.Mute,
	InfractionAction.Kick,
	InfractionAction.Ban
]);

/** The source of infractions counted by a threshold. */
export const InfractionThresholdTypeSchema = z.enum(["Manual", "Automatic"]);

/** The source of infractions counted by a threshold. */
export type InfractionThresholdType = z.infer<typeof InfractionThresholdTypeSchema>;

/** A valid permanent or positive duration string. */
const ExpirationDurationSchema = z
	.string()
	.trim()
	.min(1, "The duration cannot be empty.")
	.refine(
		value => PermanentExpirationRegex.test(value) || isPositiveDuration(value),
		"Provide a positive duration or a permanent expiration."
	);

/** A valid Discord timeout duration string. */
const MuteDurationSchema = ExpirationDurationSchema.refine(value => {
	if (PermanentExpirationRegex.test(value)) return false;

	const duration = parseDuration(value);

	return duration !== null && duration >= MinimumMuteDuration && duration <= MaximumMuteDuration;
}, "Mute durations must be between 1 minute and 28 days.");

/** The schema for one automatic infraction threshold. */
export const InfractionThresholdSchema = z
	.object({
		/** The type of infractions to apply the threshold to. */
		action: AutomaticPunishmentActionSchema,

		/** Whether the threshold counts moderator-issued or bot-issued infractions. */
		type: InfractionThresholdTypeSchema.default("Manual"),

		/** The number of infractions required to trigger the threshold. */
		count: z.number().int().positive(),

		/** The time window in milliseconds in which the infractions must occur. */
		time_window: z.number().int().positive().optional(),

		/** The action to take when the threshold is reached. */
		punishment_action: AutomaticPunishmentActionSchema,

		/** The duration of the punishment, if applicable. */
		punishment_duration: ExpirationDurationSchema.nullable().optional(),

		/** Whether subsequent qualifying infractions should repeat the punishment. */
		repeat_punishment: z.boolean().default(false)
	})
	.superRefine((threshold, context) => {
		const duration = threshold.punishment_duration;

		if (threshold.punishment_action === InfractionAction.Kick && duration != null) {
			context.addIssue({
				code: "custom",
				message: "Kick punishments cannot have a duration.",
				path: ["punishment_duration"]
			});
		}

		if (threshold.punishment_action !== InfractionAction.Mute) return;

		const result = MuteDurationSchema.safeParse(duration);

		if (!result.success) {
			context.addIssue({
				code: "custom",
				message: "Mute punishments require a duration between 1 minute and 28 days.",
				path: ["punishment_duration"]
			});
		}
	});

/** An automatic infraction threshold. */
export type InfractionThreshold = z.infer<typeof InfractionThresholdSchema>;

/**
 * User notifications available for infraction-management actions.
 */
export const InfractionManagementNotification = {
	ReasonUpdate: "ReasonUpdate",
	ExpirationUpdate: "ExpirationUpdate",
	Deletion: "Deletion"
} as const;

/** A user notification available for an infraction-management action. */
export type InfractionManagementNotification =
	(typeof InfractionManagementNotification)[keyof typeof InfractionManagementNotification];

/**
 * The schema for the infraction configuration.
 */
export const InfractionConfigSchema = z
	.object({
		/** Whether to track punishments issued through native discord actions. */
		track_native_punishments: z.boolean().default(true),

		/** Whether messages purged along with a punishment are added to its evidence as a transcript. */
		purge_evidence: z.boolean().default(true),

		/** The types of infractions to enforce a reason for. */
		enforce_reason_on: z
			.array(z.enum(InfractionAction))
			.default(Object.values(InfractionAction)),

		/** The types of infractions to notify users about. */
		notify_target_on: z
			.array(z.enum(InfractionAction))
			.default(Object.values(InfractionAction)),

		/** The infraction-management actions to notify users about. */
		notify_target_on_management: z
			.array(z.enum(InfractionManagementNotification))
			.default(Object.values(InfractionManagementNotification)),

		/** The number of infractions displayed on each list page. */
		list_page_size: z.number().int().min(1).max(10).default(5),

		/** Roles whose members cannot receive punishments. */
		immune_roles: z
			.object({
				/** Roles immune to every punishment. */
				global: z
					.array(z.string().regex(/^\d{17,20}$/))
					.max(25)
					.default([]),

				/** Roles immune to warnings. */
				warn: z
					.array(z.string().regex(/^\d{17,20}$/))
					.max(25)
					.default([]),

				/** Roles immune to mutes. */
				mute: z
					.array(z.string().regex(/^\d{17,20}$/))
					.max(25)
					.default([]),

				/** Roles immune to kicks. */
				kick: z
					.array(z.string().regex(/^\d{17,20}$/))
					.max(25)
					.default([]),

				/** Roles immune to bans. */
				ban: z
					.array(z.string().regex(/^\d{17,20}$/))
					.max(25)
					.default([])
			})
			.prefault({}),

		/**
		 * Roles whose members can delete evidence, besides members with Manage Server. Anyone who
		 * can add infractions can add evidence.
		 */
		evidence_manager_roles: z
			.array(z.string().regex(/^\d{17,20}$/))
			.max(100)
			.default([]),

		/**
		 * How many of the author's messages the transcript has when a message is added as evidence
		 * from its menu, up to and including that message.
		 */
		message_evidence_count: z.number().int().min(1).max(25).default(5),

		/** Re-posting files given as evidence to a channel of the server's own. */
		media_evidence: z
			.object({
				/** Whether files are saved. Turning it on takes accepting the warning. */
				enabled: z.boolean().default(false),

				/** Where the files are posted. */
				webhook: z
					.object({
						/** The channel where the webhook is located. */
						channel_id: z.string().regex(/^\d{17,20}$/),

						/** The webhook's URL. */
						url: z.url()
					})
					.nullable()
					.default(null),

				/**
				 * Whether the files of the message a moderator replies to are saved too. Flags
				 * override it for one command.
				 */
				save_replied_files: z.boolean().default(true),

				/** Whether deleting evidence, or its infraction, deletes its files. */
				delete_stored_files: z.boolean().default(true),

				/**
				 * Whether deleting a message in the evidence channel deletes its evidence. Anyone
				 * who can delete messages there can then delete evidence.
				 */
				delete_with_message: z.boolean().default(false),

				/** Whether files are posted as spoilers. */
				spoiler: z.boolean().default(true),

				/** Who accepted the warning. The bot records it, whatever the dashboard sends. */
				acceptance: z
					.object({
						/** The version of the warning they were shown. */
						version: z.number().int().min(1),

						/** Who accepted it. */
						user_id: z.string(),

						/** When, in milliseconds since 1970. */
						accepted_at: z.number().int().min(0)
					})
					.nullable()
					.default(null)
			})
			.prefault({}),

		/** Default values. */
		defaults: z
			.object({
				/** The default expiration time for warnings, as a string. */
				warning_expiration: ExpirationDurationSchema.nullable().default(null),

				/** The default expiration time for mutes, as a string. */
				mute_expiration: MuteDurationSchema.nullable().default(null),

				/** The default expiration time for bans, as a string. */
				ban_expiration: ExpirationDurationSchema.nullable().default(null)
			})
			.prefault({}),

		/**
		 * Additional actions performed after each non-automod punishment.
		 */
		actions: InfractionActionsConfigSchema.prefault({}),

		/** Infraction thresholds. */
		thresholds: z.array(InfractionThresholdSchema).default([])
	})
	.superRefine((infractions, context) => {
		const identities = new Set<string>();

		for (let index = 0; index < infractions.thresholds.length; index += 1) {
			const threshold = infractions.thresholds[index]!;
			const identity = JSON.stringify([
				threshold.action,
				threshold.type,
				threshold.count,
				threshold.time_window ?? null
			]);

			if (identities.has(identity)) {
				context.addIssue({
					code: "custom",
					message: "A threshold with the same action, type, count, and window already exists.",
					path: ["thresholds", index]
				});
			}

			identities.add(identity);
		}
	});

export type InfractionConfig = z.infer<typeof InfractionConfigSchema>;

/**
 * A reminder posted to a feature's review channel while something has waited too long for review.
 */
export const ReviewReminderSchema = z.object({
	/** Whether reminders are sent. */
	enabled: z.boolean().default(false),

	/** How long the oldest waiting item must have waited before a reminder, in milliseconds. */
	after_ms: z.number().int().min(300_000).max(604_800_000).default(3_600_000),

	/** The shortest time between two reminders, in milliseconds. */
	repeat_ms: z.number().int().min(900_000).max(604_800_000).default(21_600_000),

	/** Roles the reminder mentions. */
	mention_roles: z
		.array(z.string().regex(/^\d{17,20}$/))
		.max(10)
		.default([])
});

/** A feature's review reminder settings. */
export type ReviewReminderConfig = z.infer<typeof ReviewReminderSchema>;

/** The schema for guild ban-request behavior. */
export const BanRequestConfigSchema = z.object({
	/** Whether members may submit ban requests. */
	enabled: z.boolean().default(false),

	/** The webhook used to publish and update review messages. */
	webhook: z
		.object({
			/** The complete Discord webhook URL. */
			url: z.url(),

			/** The ID of the channel to which the webhook is attached. */
			channel_id: z.string().regex(/^\d{17,20}$/)
		})
		.nullable()
		.default(null),

	/** Whether Repaint should timeout a present target while the request is pending. */
	automatically_timeout: z.boolean().default(false),

	/** Whether requesters must provide a reason. */
	enforce_submission_reason: z.boolean().default(true),

	/** Whether reviewers must explain denied requests. */
	enforce_deny_reason: z.boolean().default(true),

	/** Whether an accepted request should notify its target before the ban. */
	notify_target: z.boolean().default(true),

	/** Whether the requester is told how their request went, once it's accepted or denied. */
	notify_requester: z.boolean().default(true),

	/** Roles whose members cannot be targeted by ban requests. */
	immune_roles: z.array(z.string()).default([]),

	/** Who is pinged when a request is submitted: role IDs, `here` and `everyone`. */
	notify_roles: z.array(z.string()).default([]),

	/** The only roles whose members may review requests. Discord permissions grant no access. */
	reviewer_roles: z.array(z.string().regex(/^\d{17,20}$/)).default([]),

	/**
	 * Whether acting through this feature also takes what doing it yourself would: the matching
	 * command, such as /ban, and its Discord permission, such as Ban Members.
	 */
	require_discord_permissions: z.boolean().default(false),

	/** Whether reviewed request messages should be deleted instead of updated. */
	delete_submission_on_review: z.boolean().default(false),

	/** Number of recent message seconds deleted when an accepted request is banned. */
	delete_message_seconds: z.number().int().min(0).max(604_800).nullable().default(null),

	/** A reminder posted while requests wait too long for review. */
	reminder: ReviewReminderSchema.prefault({})
});

/** Guild ban-request settings. */
export type BanRequestConfig = z.infer<typeof BanRequestConfigSchema>;

/** A positive duration used by report expiration settings. */
const ReportExpirationSchema = z
	.string()
	.trim()
	.min(1, "The duration cannot be empty.")
	.refine(isPositiveDuration, "Provide a positive duration.");

/** What happens to a waiting report when the reported message is deleted. */
const ReportDeletionOutcomeSchema = z.enum(["none", "resolve", "disregard"]).default("none");

/** The schema for guild message-report behavior. */
export const MessageReportConfigSchema = z.object({
	/** Whether members may report messages. */
	enabled: z.boolean().default(false),

	/** The webhook used to publish and update report review messages. */
	webhook: z
		.object({
			/** The complete Discord webhook URL. */
			url: z.url(),

			/** The ID of the channel to which the webhook is attached. */
			channel_id: z.string().regex(/^\d{17,20}$/)
		})
		.nullable()
		.default(null),

	/** Whether reporters must provide a reason through a modal. */
	enforce_report_reason: z.boolean().default(true),

	/** User-facing copy displayed by the report-reason modal. */
	reason_modal: z
		.object({
			/** The modal title. */
			title: z.string().trim().min(1).max(45).default("Report Message"),
			/** The report-reason field label. */
			label: z.string().trim().min(1).max(45).default("Reason"),
			/** The optional report-reason field placeholder. */
			placeholder: z.string().trim().min(1).max(100).nullable().default(null)
		})
		.prefault({}),

	/** The reason used when reporters are not required to provide one. */
	default_reason: z.string().trim().min(1).max(1_024).nullable().default(null),

	/** Whether the reported message author must still be a guild member. */
	enforce_member_in_guild: z.boolean().default(true),

	/** Whether reviewed webhook submissions should be deleted instead of updated. */
	delete_submission_on_review: z.boolean().default(false),

	/** The delay before untouched reports are automatically disregarded. */
	auto_disregard_after: ReportExpirationSchema.nullable().default(null),

	/** What Repaint does with reports by itself. Everything here starts off. */
	automation: z
		.object({
			/**
			 * What happens to a waiting report when the reported message is deleted, by who
			 * deleted it. A deletion Repaint can't explain has no rule.
			 */
			on_message_deleted: z
				.object({
					/** Repaint by itself: automod or custom commands. */
					repaint: ReportDeletionOutcomeSchema,
					/** A moderator through Repaint, including from the report. */
					reviewer: ReportDeletionOutcomeSchema,
					/** A moderator in Discord. */
					moderator: ReportDeletionOutcomeSchema,
					/** Another bot. */
					bot: ReportDeletionOutcomeSchema,
					/** A ban's purge. */
					ban: ReportDeletionOutcomeSchema,
					/** The author, or a bot deleting one message: Discord logs neither. */
					author: ReportDeletionOutcomeSchema
				})
				.prefault({}),

			/** Whether resolving a report deletes the reported message. */
			delete_message_on_resolve: z.boolean().default(false)
		})
		.prefault({}),

	/** Roles whose members cannot be reported. */
	immune_roles: z.array(z.string().regex(/^\d{17,20}$/)).default([]),

	/** Who is pinged when a report is submitted: role IDs, `here` and `everyone`. */
	notify_roles: z
		.array(z.union([z.enum(["here", "everyone"]), z.string().regex(/^\d{17,20}$/)]))
		.default([]),

	/** The only roles whose members may review reports. Discord permissions grant no access. */
	reviewer_roles: z.array(z.string().regex(/^\d{17,20}$/)).default([]),

	/**
	 * Whether acting through this feature also takes what doing it yourself would: the matching
	 * command, such as /ban, and its Discord permission, such as Ban Members.
	 */
	require_discord_permissions: z.boolean().default(false),

	/** Members prevented from submitting reports, each until a time or until lifted. */
	blacklisted_users: z.array(ReportBlockSchema).default([]),

	/** A reminder posted while reports wait too long for review. */
	reminder: ReviewReminderSchema.prefault({})
});

/** Guild message-report settings. */
export type MessageReportConfig = z.infer<typeof MessageReportConfigSchema>;

/**
 * A Zod schema for validating response keys.
 */
const GuildResponseKeySchema = z.custom<GuildResponseKey>(value => {
	return (
		typeof value === "string" &&
		Object.hasOwn(RESPONSE_DEFINITIONS, value) &&
		isGuildResponseKey(value as ResponseKey)
	);
}, "Unknown or non-guild response key.");

/** The schema for canonical message command names and aliases. */
const MessageCommandNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(32)
	.regex(
		/^[a-z0-9]+(?:-[a-z0-9]+)*$/,
		"Message command names may only contain lowercase letters, numbers, and separating dashes."
	);

/** The schema for the names command settings are saved under, which menu commands have too. */
const CommandNameSchema = z
	.string()
	.trim()
	.refine(
		name => commandMenu(name) !== null || MessageCommandNameSchema.safeParse(name).success,
		"Unknown command name."
	);

/** Built-in canonical names and aliases mapped to their owning command. */
const BuiltInCommandOwners = new Map<string, string>();

for (const command of BuiltInCommandDefinitions) {
	BuiltInCommandOwners.set(command.name, command.name);

	for (const alias of command.aliases) {
		BuiltInCommandOwners.set(alias, command.name);
	}
}

/** A custom command, checked step by step against the variables available to each step. */
export const CustomCommandSchema = CustomCommandObjectSchema.superRefine((command, context) => {
	for (const diagnostic of analyzeCustomCommand(command).diagnostics) {
		context.addIssue({
			code: "custom",
			message: diagnostic.message,
			path: [...diagnostic.path]
		});
	}
});

/**
 * A table of keys and values that custom commands look up, such as FAQ answers.
 */
export const CustomCommandTableSchema = z
	.object({
		/** The name steps use to look it up. */
		name: StepIdSchema,

		/** What the table holds. */
		description: z.string().trim().max(100).default(""),

		/** The entries, each a key and its value. */
		entries: z
			.array(
				z.object({
					key: z.string().trim().min(1, "Enter a key.").max(100),
					value: z.string().min(1, "Enter a value.").max(4_000)
				})
			)
			.max(maximumTierLimit("custom_command_table_entries"))
			.default([])
	})
	.superRefine((table, context) => {
		const keys = new Set<string>();

		table.entries.forEach((entry, index) => {
			const key = entry.key.toLowerCase();
			if (keys.has(key))
				context.addIssue({
					code: "custom",
					message: `"${entry.key}" is already a key.`,
					path: ["entries", index, "key"]
				});
			keys.add(key);
		});
	});

/**
 * Checks that table names are unique and that every table a command uses exists.
 */
function validateTableReferences(
	commands: {
		custom: CustomCommand[];
		tables: { name: string }[];
	},
	context: z.RefinementCtx
): void {
	const names = new Set<string>();

	commands.tables.forEach((table, index) => {
		if (names.has(table.name))
			context.addIssue({
				code: "custom",
				message: `Another table is already named "${table.name}".`,
				path: ["tables", index, "name"]
			});
		names.add(table.name);
	});

	const visit = (steps: readonly CustomCommandStep[], path: (string | number)[]): void =>
		steps.forEach((step, index) => {
			const stepPath = [...path, index];

			if (step.type === "Lookup" && !names.has(step.table))
				context.addIssue({
					code: "custom",
					message: `There is no table named "${step.table}".`,
					path: [...stepPath, "table"]
				});

			for (const [key, list] of nestedStepLists(step)) visit(list, [...stepPath, ...key]);
		});

	commands.custom.forEach((command, index) => {
		visit(command.steps, ["custom", index, "steps"]);

		command.arguments.forEach((argument, position) => {
			if (argument.autocomplete !== null && !names.has(argument.autocomplete))
				context.addIssue({
					code: "custom",
					message: `There is no table named "${argument.autocomplete}".`,
					path: ["custom", index, "arguments", position, "autocomplete"]
				});
		});
	});
}

/**
 * Converts punishment commands from before custom commands into equivalent custom commands, so
 * saved configurations keep working.
 *
 * @param value The raw command settings.
 * @returns The settings with `punishments` moved into `custom`.
 */
function convertPunishmentCommands(value: unknown): unknown {
	if (!value || typeof value !== "object" || !("punishments" in value)) return value;

	const { punishments, ...rest } = value as Record<string, unknown> & { punishments: unknown };
	if (!Array.isArray(punishments)) return rest;

	const converted = punishments
		.filter(
			(entry): entry is Record<string, unknown> =>
				typeof entry === "object" && entry !== null && typeof entry.name === "string"
		)
		.map(entry =>
			createPunishmentPreset({
				name: entry.name as string,
				action: entry.action as CustomCommandPunishment,
				description:
					typeof entry.description === "string" ? entry.description : undefined,
				reason: typeof entry.reason === "string" ? entry.reason : null,
				duration: typeof entry.duration === "string" ? entry.duration : null
			})
		);
	const custom = Array.isArray(rest.custom) ? rest.custom : [];

	return { ...rest, custom: [...custom, ...converted] };
}

/** The schema for command-specific override settings. */
export const CommandOverrideSchema = z
	.object({
		/** Whether this command is enabled, or nothing to use the command's own default. */
		enabled: z.boolean().optional(),

		/** Whether this command should respond ephemerally. */
		ephemeral: z.boolean().optional(),

		/** Delay before deleting the invoking message, or null to retain it. */
		delete_input_after: DeletionDelaySchema.nullable().optional(),

		/** Delay before deleting command output, or null to retain it. */
		delete_output_after: DeletionDelaySchema.nullable().optional(),

		/** Message-command aliases replacing the command's built-in defaults. */
		aliases: z.array(MessageCommandNameSchema).max(25).optional()
	})
	.superRefine((override, context) => {
		if (!override.aliases) return;

		const aliases = new Set<string>();

		for (let index = 0; index < override.aliases.length; index++) {
			const alias = override.aliases[index]!;

			if (aliases.has(alias)) {
				context.addIssue({
					code: "custom",
					message: `Duplicate message command alias "${alias}".`,
					path: ["aliases", index]
				});
			}

			aliases.add(alias);
		}
	});

/** The schema for global command settings and command-specific overrides. */
export const CommandConfigSchema = z.preprocess(
	convertPunishmentCommands,
	z
		.object({
			/** The prefixes that can invoke message commands. */
			prefixes: z
				.array(z.string().trim().min(1, "Prefixes cannot be empty."))
				.default(["!"]),

			/** Whether mentioning Repaint should not invoke message commands. */
			disable_mention_prefix: z.boolean().default(false),

			/** Whether interaction commands respond ephemerally by default. */
			ephemeral: z.boolean().default(false),

			/** Commands built from steps, available through messages and slash commands. */
			custom: z.array(CustomCommandSchema).max(MaximumCustomCommands).default([]),

			/** Key and value tables that custom commands look up and suggest from. */
			tables: z
				.array(CustomCommandTableSchema)
				.max(maximumTierLimit("custom_command_tables"))
				.default([]),

			/** Command-specific behavior keyed by canonical command name. */
			overrides: z.record(CommandNameSchema, CommandOverrideSchema).default({})
		})
		.superRefine((commands, context) => {
			const prefixes = new Set<string>();

			for (let index = 0; index < commands.prefixes.length; index += 1) {
				const prefix = commands.prefixes[index]!;

				if (prefixes.has(prefix)) {
					context.addIssue({
						code: "custom",
						message: `Duplicate message command prefix "${prefix}".`,
						path: ["prefixes", index]
					});
				}

				prefixes.add(prefix);
			}

			validateTableReferences(commands, context);

			const commandNames = new Set(Object.keys(commands.overrides));
			const customNames = new Map<string, string>();

			for (let index = 0; index < commands.custom.length; index++) {
				const command = commands.custom[index]!;

				for (const [position, name] of [command.name, ...command.aliases].entries()) {
					const path =
						position === 0
							? ["custom", index, "name"]
							: ["custom", index, "aliases", position - 1];
					const builtInOwner = BuiltInCommandOwners.get(name);
					const owner = customNames.get(name);

					if (builtInOwner !== undefined) {
						context.addIssue({
							code: "custom",
							message: `"${name}" is already used by the built-in "${builtInOwner}" command.`,
							path
						});
					} else if (owner !== undefined) {
						context.addIssue({
							code: "custom",
							message:
								owner === command.name
									? `"${name}" is listed twice.`
									: `"${name}" is already used by the "${owner}" command.`,
							path
						});
					}

					customNames.set(name, command.name);
				}

				commandNames.add(command.name);
			}

			const aliases = new Map<string, string>(
				commands.custom.flatMap(command =>
					command.aliases.map(alias => [alias, command.name] as const)
				)
			);

			for (const [commandName, override] of Object.entries(commands.overrides)) {
				for (let index = 0; index < (override.aliases?.length ?? 0); index++) {
					const alias = override.aliases![index]!;
					const owner = aliases.get(alias);
					const builtInOwner = BuiltInCommandOwners.get(alias);

					if (
						alias === commandName ||
						commandNames.has(alias) ||
						owner !== undefined ||
						(builtInOwner !== undefined && builtInOwner !== commandName)
					) {
						context.addIssue({
							code: "custom",
							message:
								builtInOwner !== undefined && builtInOwner !== commandName
									? `Message command alias "${alias}" is reserved by built-in command "${builtInOwner}".`
									: owner === undefined
										? `Message command alias "${alias}" conflicts with a command name.`
										: `Message command alias "${alias}" is already assigned to "${owner}".`,
							path: ["overrides", commandName, "aliases", index]
						});
					}

					aliases.set(alias, commandName);
				}
			}
		})
);

/** Global command settings and command-specific overrides. */
export type CommandConfig = z.infer<typeof CommandConfigSchema>;

/** Settings that override the global behavior of one command. */
export type CommandOverride = z.infer<typeof CommandOverrideSchema>;

/** The schema for guild highlight settings. */
export const HighlightConfigSchema = z.object({
	/** Whether Repaint should process highlights in this guild. */
	enabled: z.boolean().default(false),

	/** The maximum number of patterns one member may configure. */
	max_patterns: z
		.number()
		.int()
		.positive()
		.max(maximumTierLimit("highlight_patterns"))
		.default(15),

	/** The minimum delay between notifications triggered by the same message author. */
	notification_cooldown_ms: DeletionDelaySchema.default(15_000)
});

/** Guild highlight settings. */
export type HighlightConfig = z.infer<typeof HighlightConfigSchema>;

/** Whether a quick action channel scope includes or excludes its channel. */
export const QuickActionChannelScopeTypeSchema = z.enum(["Include", "Exclude"]);

/** A channel, thread, or category scope applied to a quick action. */
export const QuickActionChannelScopeSchema = z.object({
	/** The scoped channel, thread, or category ID. */
	channel_id: z.string().regex(/^\d{17,20}$/),

	/** Whether the channel is included or excluded. */
	type: QuickActionChannelScopeTypeSchema
});

/** A channel, thread, or category scope applied to a quick action. */
export type QuickActionChannelScope = z.infer<typeof QuickActionChannelScopeSchema>;

/** A collection of non-conflicting quick-action channel scopes. */
const QuickActionChannelScopesSchema = z
	.array(QuickActionChannelScopeSchema)
	.superRefine((scopes, context) => {
		const channelIds = new Set<string>();

		for (let index = 0; index < scopes.length; index += 1) {
			const channelId = scopes[index]!.channel_id;
			if (!channelIds.has(channelId)) {
				channelIds.add(channelId);
				continue;
			}

			context.addIssue({
				code: "custom",
				message: "A channel may only appear in one quick-action scope.",
				path: [index, "channel_id"]
			});
		}
	});

/** Whether a reaction-triggered moderation action may run. */
const QuickActionToggleSchema = z.object({
	/** Whether this quick action type may execute. */
	enabled: z.boolean().default(false)
});

/**
 * Who may use a quick action and where. Spread after each action's own limit, since the
 * dashboard lists settings in declaration order.
 */
const QuickActionAccessShape = {
	/** Roles whose members may configure and execute this quick action type. */
	allowed_roles: z.array(z.string().regex(/^\d{17,20}$/)).default([]),

	/** Channel, thread, and category scopes controlling where it may execute. */
	channel_scopes: QuickActionChannelScopesSchema.default([]),

	/**
	 * Whether using it also takes the matching Discord permission: Timeout Members for quick
	 * mutes, and Manage Messages in the channel for quick purges.
	 */
	require_discord_permissions: z.boolean().default(false)
};

/** The schema for reaction-triggered quick moderation actions. */
export const QuickActionConfigSchema = z.object({
	/** The maximum number of each quick action type one member may configure. */
	max_actions_per_user: z.number().int().positive().max(100).default(10),

	/** Quick mute behavior. */
	mutes: QuickActionToggleSchema.extend({
		/** The largest purge attached to a quick mute. */
		purge_limit: z.number().int().min(0).max(500).default(100),

		/** Whether the purge's transcript link is added to the mute's evidence. */
		purge_evidence: z.boolean().default(true),

		...QuickActionAccessShape
	}).prefault({}),

	/** Quick purge behavior. */
	purges: QuickActionToggleSchema.extend({
		/** The largest quick purge a member may configure. */
		maximum: z.number().int().positive().max(500).default(100),

		...QuickActionAccessShape
	}).prefault({})
});

/** Guild settings for reaction-triggered quick moderation actions. */
export type QuickActionConfig = z.infer<typeof QuickActionConfigSchema>;

/**
 * The channel permissions a lock can deny, named as in Discord's permission flags.
 */
export const LOCK_PERMISSIONS = [
	"SendMessages",
	"SendMessagesInThreads",
	"CreatePublicThreads",
	"CreatePrivateThreads",
	"AddReactions",
	"AttachFiles",
	"EmbedLinks",
	"UseExternalEmojis",
	"UseExternalStickers",
	"SendVoiceMessages",
	"SendPolls",
	"UseApplicationCommands",
	"Connect",
	"Speak",
	"Stream",
	"ViewChannel"
] as const;

/** A channel permission a lock can deny. */
export type LockPermission = (typeof LOCK_PERMISSIONS)[number];

/** The schema for channel locks and server lockdowns. */
export const LockdownConfigSchema = z.object({
	/** The permissions denied to each locked role. */
	denied_permissions: z
		.array(z.enum(LOCK_PERMISSIONS))
		.min(1, "Choose at least one permission to deny.")
		.default([
			"SendMessages",
			"SendMessagesInThreads",
			"CreatePublicThreads",
			"CreatePrivateThreads",
			"AddReactions"
		]),

	/** The roles whose permissions are denied, or none to lock @everyone only. */
	locked_roles: z
		.array(z.string().regex(/^\d{17,20}$/))
		.max(25)
		.default([]),

	/** The channels a lockdown locks. */
	lockdown_channels: z
		.array(z.string().regex(/^\d{17,20}$/))
		.max(250)
		.default([]),

	/** Whether moderators must give a reason to lock or unlock. */
	enforce_reason: z.boolean().default(false)
});

/** Guild settings for channel locks and server lockdowns. */
export type LockdownConfig = z.infer<typeof LockdownConfigSchema>;

/** One day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * What happens to a member who fails join screening or joins during a raid. Every member is
 * logged either way, so None only logs them.
 */
export const JOIN_PROTECTION_ACTIONS = ["None", "AddRoles", "Kick", "Ban"] as const;

/** What happens to a member who fails join screening or joins during a raid. */
export type JoinProtectionAction = (typeof JOIN_PROTECTION_ACTIONS)[number];

/** The schema for screening new members and detecting raids. */
export const JoinProtectionConfigSchema = z.object({
	/** Whether new members are checked against the screening rules. */
	screen_joins: z.boolean().default(false),

	/** The youngest account allowed to join, in milliseconds, or null to allow any age. */
	minimum_account_age_ms: z
		.number()
		.int()
		.min(60_000)
		.max(365 * DAY_MS)
		.nullable()
		.default(null),

	/** Whether accounts without a profile picture fail screening. */
	require_avatar: z.boolean().default(false),

	/**
	 * The dictionaries of regular expressions that fail screening when they match a username or
	 * display name.
	 */
	blocked_username_pattern_dictionaries: DictionaryReferencesSchema.default([]),

	/** The disguises names are also read through, when looking for blocked patterns. */
	...DisguiseSwitches,

	/** What happens to a member who fails screening. */
	screening_action: z.enum(JOIN_PROTECTION_ACTIONS).default("Kick"),

	/** The roles given to a member who fails screening, when the action adds roles. */
	screening_roles: z
		.array(z.string().regex(/^\d{17,20}$/))
		.max(10)
		.default([]),

	/** Whether bursts of joins start raid mode. */
	detect_raids: z.boolean().default(false),

	/** How many joins within the window start raid mode. */
	raid_join_threshold: z.number().int().min(2).max(1_000).default(10),

	/** How far back joins are counted, in milliseconds. */
	raid_join_window_ms: z.number().int().min(1_000).max(600_000).default(10_000),

	/** How long raid mode lasts once it starts, in milliseconds. */
	raid_mode_duration_ms: z.number().int().min(60_000).max(DAY_MS).default(600_000),

	/** What happens to members who joined in the burst and to everyone who joins during raid mode. */
	raid_action: z.enum(JOIN_PROTECTION_ACTIONS).default("None"),

	/** The roles given to raid members, when the action adds roles. */
	raid_roles: z
		.array(z.string().regex(/^\d{17,20}$/))
		.max(10)
		.default([]),

	/** Whether raid mode also starts a lockdown that ends with it. */
	raid_lockdown: z.boolean().default(false)
});

/** Guild settings for screening new members and detecting raids. */
export type JoinProtectionConfig = z.infer<typeof JoinProtectionConfigSchema>;

/**
 * How far above a channel's normal pace automatic slowmode triggers: Low needs 4 times the
 * normal pace, Normal 3 times, High 2 times.
 */
export const ADAPTIVE_SLOWMODE_SENSITIVITIES = ["Low", "Normal", "High"] as const;

/** How far above a channel's normal pace automatic slowmode triggers. */
export type AdaptiveSlowmodeSensitivity = (typeof ADAPTIVE_SLOWMODE_SENSITIVITIES)[number];

/** The most channels adaptive slowmode can watch in one guild. */
export const MAXIMUM_ADAPTIVE_SLOWMODE_CHANNELS = 100;

/** A slowmode Discord accepts: whole seconds, up to 6 hours. */
const SlowmodeMsSchema = z
	.number()
	.int()
	.min(1_000)
	.max(21_600_000)
	.refine(value => value % 1_000 === 0, "Slowmode is set in whole seconds.");

/** The fields every adaptive slowmode group has. */
const AdaptiveSlowmodeGroupFields = {
	/** A name to tell groups apart. */
	name: z.string().trim().min(1).max(64),

	/** The text channels the group watches. */
	channels: z
		.array(z.string().regex(/^\d{17,20}$/))
		.min(1)
		.max(MAXIMUM_ADAPTIVE_SLOWMODE_CHANNELS)
};

/** One rule for a group that uses set thresholds. */
export const AdaptiveSlowmodeTriggerSchema = z
	.object({
		/** How many messages within the window apply the rule. */
		messages: z.number().int().min(2).max(10_000),

		/**
		 * The fewest different people the messages must come from. Repaint looks at up to the latest
		 * 32 messages, so this can't be higher than 32.
		 */
		authors: z.number().int().min(1).max(32).default(3),

		/** How far back messages are counted, in milliseconds. */
		window_ms: z
			.number()
			.int()
			.min(1_000)
			.max(60_000)
			.refine(value => value % 1_000 === 0, "The window is counted in whole seconds.")
			.default(10_000),

		/** The slowmode the rule sets. */
		slowmode_ms: SlowmodeMsSchema
	})
	.refine(trigger => trigger.authors <= trigger.messages, {
		message: "A rule can't need more people than messages.",
		path: ["authors"]
	});

/** A group of channels watched by adaptive slowmode. */
export const AdaptiveSlowmodeGroupSchema = z.discriminatedUnion("type", [
	z.object({
		/** Repaint compares each channel to its own normal pace. */
		type: z.literal("Automatic"),
		...AdaptiveSlowmodeGroupFields,

		/** The highest slowmode Repaint sets. */
		maximum_slowmode_ms: SlowmodeMsSchema.default(30_000),

		/** How far above the normal pace a channel must go. */
		sensitivity: z.enum(ADAPTIVE_SLOWMODE_SENSITIVITIES).default("Normal"),

		/** The fewest messages in 10 seconds that can trigger, however quiet the channel is. */
		minimum_messages: z.number().int().min(3).max(1_000).default(15)
	}),
	z.object({
		/** The server's own rules decide the slowmode. */
		type: z.literal("Thresholds"),
		...AdaptiveSlowmodeGroupFields,

		/** The rules. When several match, the highest slowmode wins. */
		triggers: z.array(AdaptiveSlowmodeTriggerSchema).min(1).max(10)
	})
]);

/** A group of channels watched by adaptive slowmode. */
export type AdaptiveSlowmodeGroup = z.infer<typeof AdaptiveSlowmodeGroupSchema>;

/** The schema for raising slowmode when channels get busy. */
export const AdaptiveSlowmodeConfigSchema = z
	.object({
		/** The watched channel groups. */
		groups: z.array(AdaptiveSlowmodeGroupSchema).max(25).default([]),

		/** How long a channel must stay calm before each step down, in milliseconds. */
		calm_period_ms: z.number().int().min(30_000).max(1_800_000).default(120_000)
	})
	.superRefine((settings, context) => {
		const seen = new Set<string>();

		for (let index = 0; index < settings.groups.length; index += 1) {
			for (const channelId of settings.groups[index]!.channels) {
				if (seen.has(channelId))
					context.addIssue({
						code: "custom",
						message: "A channel can only be in one adaptive slowmode group.",
						path: ["groups", index, "channels"]
					});

				seen.add(channelId);
			}
		}

		if (seen.size > MAXIMUM_ADAPTIVE_SLOWMODE_CHANNELS)
			context.addIssue({
				code: "custom",
				message: `Adaptive slowmode can watch up to ${MAXIMUM_ADAPTIVE_SLOWMODE_CHANNELS} channels.`,
				path: ["groups"]
			});
	});

/** Guild settings for raising slowmode when channels get busy. */
export type AdaptiveSlowmodeConfig = z.infer<typeof AdaptiveSlowmodeConfigSchema>;

/**
 * The schema for a response override.
 */
export const ResponseOverrideSchema = z.object({
	/** The response key to override. */
	key: GuildResponseKeySchema,

	/** Whether Repaint should deliver this response. */
	enabled: z.boolean().default(true),

	/** The replacement response template. */
	template: ResponseTemplateSchema,

	/** The built-in files the guild removed from the response; every other one is sent. */
	removed_attachments: z.array(z.string().min(1).max(64)).max(16).optional()
});

/** A persisted guild response override. */
export type ResponseOverride = z.infer<typeof ResponseOverrideSchema>;

/** The schema for guild-wide response settings and overrides. */
export const ResponseConfigSchema = z
	.object({
		/** The delay before error responses are deleted, or null to retain them. */
		error_delete_after_ms: z.number().int().positive().max(20_000).nullable().default(null),

		/** Guild-authored response templates keyed by their stable response key. */
		overrides: z.array(ResponseOverrideSchema).default([])
	})
	.superRefine((responses, context) => {
		const keys = new Set<GuildResponseKey>();

		for (let index = 0; index < responses.overrides.length; index += 1) {
			const override = responses.overrides[index]!;
			const key = override.key;
			const definition = RESPONSE_DEFINITIONS[key];
			const attachments: Readonly<Record<string, unknown>> =
				"attachments" in definition ? definition.attachments : {};

			for (const [attachmentIndex, attachment] of (
				override.removed_attachments ?? []
			).entries()) {
				if (!Object.hasOwn(attachments, attachment)) {
					context.addIssue({
						code: "custom",
						message: `Response "${key}" has no built-in attachment "${attachment}".`,
						path: ["overrides", index, "removed_attachments", attachmentIndex]
					});
				}
			}

			if (keys.has(key)) {
				context.addIssue({
					code: "custom",
					message: `Duplicate response override "${key}".`,
					path: ["overrides", index, "key"]
				});
			}

			keys.add(key);
		}
	});

/** Guild-wide response settings and overrides. */
export type ResponseConfig = z.infer<typeof ResponseConfigSchema>;

/** A user-owned override for the highlight notification response. */
export const UserHighlightNotificationSchema = z.object({
	/** Whether Repaint should deliver highlight notifications to the user. */
	enabled: z.boolean().default(true),

	/** The replacement notification template, or the built-in template when omitted. */
	template: ResponseTemplateSchema.optional()
});

/** The schema for user-owned Repaint settings. */
export const UserConfigSchema = z.object({
	/** User-owned highlight settings. */
	highlights: z
		.object({
			/** The user's highlight notification override, or null to use Repaint's default. */
			notification: UserHighlightNotificationSchema.nullable().default(null)
		})
		.prefault({})
});

/** A complete validated user configuration. */
export type RawUserConfig = z.infer<typeof UserConfigSchema>;

/**
 * The schema for a rule that frees space in one store before it fills up.
 */
export const StorageCleanupRuleSchema = z
	.object({
		/** Whether the rule runs. */
		enabled: z.boolean(),

		/** Usage, as a percentage of the quota, that starts a cleanup. */
		trigger_percent: z.number().int().min(50).max(99),

		/** Usage, as a percentage of the quota, that a cleanup works down to. */
		target_percent: z.number().int().min(0).max(95),

		/** Only items older than this are deleted, in milliseconds. Null means any age. */
		older_than_ms: z
			.number()
			.int()
			.min(60 * 60 * 1_000)
			.max(365 * DAY_MS)
			.nullable(),

		/** Whether newer items may be deleted when older ones aren't enough to reach the target. */
		bypass_overflow: z.boolean()
	})
	.refine(rule => rule.target_percent < rule.trigger_percent, {
		message: "Clean down to a lower percentage than the one cleanup starts at.",
		path: ["target_percent"]
	});

/** A rule that frees space in one store before it fills up. */
export type StorageCleanupRule = z.infer<typeof StorageCleanupRuleSchema>;

/** The schema for storage settings. */
export const StorageConfigSchema = z.object({
	/** The cleanup rule of each store. */
	cleanup: z
		.object({
			/** Cached messages, which many features read. On by default so the cache never fills. */
			messages: StorageCleanupRuleSchema.default({
				enabled: true,
				trigger_percent: 90,
				target_percent: 80,
				older_than_ms: null,
				bypass_overflow: false
			}),

			/** Transcripts, removed whole with their media references. */
			transcripts: StorageCleanupRuleSchema.default({
				enabled: false,
				trigger_percent: 90,
				target_percent: 75,
				older_than_ms: 30 * DAY_MS,
				bypass_overflow: false
			}),

			/** Saved transcript media. */
			media: StorageCleanupRuleSchema.default({
				enabled: false,
				trigger_percent: 90,
				target_percent: 75,
				older_than_ms: 30 * DAY_MS,
				bypass_overflow: false
			}),

			/**
			 * Anomaly detection data. It never removes open cases, so it's on by default: without
			 * it, detection stops recording signals once its storage fills up.
			 */
			detection: StorageCleanupRuleSchema.default({
				enabled: true,
				trigger_percent: 90,
				target_percent: 75,
				older_than_ms: null,
				bypass_overflow: false
			})
		})
		.prefault({})
});

/** Storage settings. */
export type StorageConfig = z.infer<typeof StorageConfigSchema>;

/**
 * The schema for the guild configuration.
 */
/**
 * A server's configuration, as its fields are checked.
 */
const GuildConfigObjectSchema = z.object({
	/**
	 * Log destinations and category-specific exclusions.
	 */
	logging: LoggingConfigSchema.prefault({}),
	/** Encrypted message transcripts generated by moderation workflows. */
	transcripts: z
		.object({
			/** Whether message-related actions may create transcripts. */
			enabled: z.boolean().default(true),
			/**
			 * How long generated transcripts may be opened, in days. Null keeps them as long as the
			 * tier allows: its retention limit, or until storage cleanup removes them on tiers with
			 * no limit.
			 */
			retention_days: z.number().int().min(7).max(365).nullable().default(null)
		})
		.prefault({}),
	/** Additional members and roles allowed to configure this guild. */
	dashboard: DashboardConfigSchema.prefault({}),

	/**
	 * Automated moderation rules and delivery settings.
	 */
	automod: AutomodConfigSchema.prefault({}),

	/** The infraction configuration for the guild. */
	infractions: InfractionConfigSchema.prefault({}),

	/** Ban-request submission and review settings. */
	ban_requests: BanRequestConfigSchema.prefault({}),

	/** Message-report submission and review settings. */
	message_reports: MessageReportConfigSchema.prefault({}),

	/** Global command settings and command-specific overrides. */
	commands: CommandConfigSchema.prefault({}),

	/** Highlight matching and notification settings. */
	highlights: HighlightConfigSchema.prefault({}),

	/** Reaction-triggered moderation settings. */
	quick_actions: QuickActionConfigSchema.prefault({}),

	/** Channel lock and server lockdown settings. */
	lockdown: LockdownConfigSchema.prefault({}),

	/** New member screening and raid detection settings. */
	join_protection: JoinProtectionConfigSchema.prefault({}),

	/** Slowmode raised automatically when channels get busy. */
	adaptive_slowmode: AdaptiveSlowmodeConfigSchema.prefault({}),

	/** Storage cleanup rules. */
	storage: StorageConfigSchema.prefault({}),

	/** Anomaly detection signals and flows. */
	detection: DetectionConfigSchema.prefault({}),

	/** Guild-wide response settings and overrides. */
	responses: ResponseConfigSchema.default({
		error_delete_after_ms: null,
		overrides: []
	}),

	/** The server's lists of words, patterns, and domains, which other settings choose from. */
	dictionaries: DictionariesSchema
});

/**
 * A server's configuration. Lists that older settings held inline are moved into dictionaries,
 * older flow levels' actions into steps, and older log channels into lists, as it's read, so every
 * place that reads a stored config gets the current shape.
 */
export const GuildConfigSchema = z.preprocess(
	config => migrateLogChannels(migrateFlowLevels(migrateConfigDictionaries(config))),
	GuildConfigObjectSchema
);

export type RawGuildConfig = z.infer<typeof GuildConfigSchema>;

/**
 * Checks whether a duration string represents a positive, valid date offset.
 *
 * @param value The duration string to inspect.
 * @returns Whether the duration can safely produce a future JavaScript date.
 */
function isPositiveDuration(value: string): boolean {
	const duration = parseDuration(value);

	return (
		duration !== null &&
		duration > 0 &&
		Number.isFinite(new Date(Date.now() + duration).getTime())
	);
}

/**
 * A default guild configuration object.
 * This is used when creating a new configuration entry for a guild,
 * as well as when a guild's stored configuration ends up being invalid.
 */
export const DefaultGuildConfig: RawGuildConfig = GuildConfigSchema.parse({});

/** The default configuration used when a user has not customized Repaint. */
export const DefaultUserConfig: RawUserConfig = UserConfigSchema.parse({});
