import { SignalSource } from "@repaint/database";
import { parseDuration } from "@repaint/utils/duration";
import { z } from "zod";

import { DictionaryReferencesSchema } from "../dictionaries/Dictionaries.js";
import { LogWebhookSchema } from "../Logging.js";
import { limitCeiling } from "../Tiers.js";
import type { DetectionActionConfigSchema } from "./Actions.js";
import { AccountContentSchema } from "./AccountSettings.js";
import { AltPatternListSchema } from "./AltPatterns.js";
import { analyzeFlow } from "./FlowAnalysis.js";
import { RiskSettingsSchema } from "./RiskSettings.js";
import { routeProblems } from "./Routes.js";
import { ScanConditionSchema } from "./ScanConditions.js";
import { FlowStepListSchema } from "./Steps.js";
import type { Immutable } from "./Types.js";

/**
 * The longest a signal may keep counting toward a score, in milliseconds.
 */
export const MAX_SIGNAL_LIFETIME_MS = 90 * 86_400_000;

/**
 * The shortest lifetime a server may give a signal kind, in milliseconds.
 */
const MIN_SIGNAL_LIFETIME_MS = 60_000;

/**
 * The most signal kinds a server can configure.
 */
const MAX_SIGNAL_KIND_SETTINGS = 200;

/**
 * A namespaced signal kind, such as `repaint.content.category`.
 */
export const SignalKindSchema = z
	.string()
	.max(100)
	.regex(
		/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/,
		"Use a namespaced kind, such as repaint.content.category."
	);

/**
 * How long a kind's signals count, written as a duration such as `24h`.
 */
export const SignalLifetimeSchema = z
	.string()
	.trim()
	.refine(value => {
		const duration = parseDuration(value);

		return (
			duration !== null &&
			duration >= MIN_SIGNAL_LIFETIME_MS &&
			duration <= MAX_SIGNAL_LIFETIME_MS
		);
	}, "Use a duration from 1 minute to 90 days.");

/**
 * What every custom signal's kind starts with. These kinds come only from a server's own custom
 * signals.
 */
export const CUSTOM_SIGNAL_KIND_PREFIX = "repaint.content.custom.";

/**
 * The highest score on Jev's evidence scale, which starts at 0.
 */
export const MAX_EVIDENCE_SCORE = 4;

/**
 * The ID and name kept for the built-in signal that watches for attempts to get around a server's
 * filters.
 */
export const RESERVED_CUSTOM_SIGNAL = { id: "filter_bypass", name: "Filter bypass" } as const;

/**
 * The built-in check for attempts to get blocked terms past a word filter. Jev judges it from the
 * terms it's given. Repaint matches no term or pattern against content itself.
 */
export const FilterBypassSchema = z.object({
	/** Whether content is checked for it. */
	enabled: z.boolean().default(false),

	/** The score on Jev's 0 to 4 evidence scale at which a result becomes a signal. */
	cutoff: z.number().min(0.5).max(MAX_EVIDENCE_SCORE).default(2),

	/** Whether the keywords and patterns of the server's Discord AutoMod rules are blocked terms. */
	use_automod_rules: z.boolean().default(false),

	/** Dictionaries of words and phrases that are blocked terms. */
	word_dictionaries: DictionaryReferencesSchema.default([]),

	/** Dictionaries of regular expressions that describe blocked text. Jev reads them. */
	pattern_dictionaries: DictionaryReferencesSchema.default([]),

	/** Only ask about messages where this holds. Empty asks about every one. */
	ask_when: ScanConditionSchema
});

/**
 * A server's own check: instructions Jev follows when it reads content.
 */
export const CustomSignalSchema = z.object({
	/** A stable identifier. Its kind carries it, so changing it starts the signal over. */
	id: z
		.string()
		.regex(/^[a-z0-9][a-z0-9_]{0,31}$/, "Use up to 32 lowercase letters, digits, or _.")
		.refine(id => id !== RESERVED_CUSTOM_SIGNAL.id, "That ID belongs to a built-in signal."),

	/** The name moderators see. */
	name: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.refine(
			name => comparableName(name) !== comparableName(RESERVED_CUSTOM_SIGNAL.name),
			"That name belongs to a built-in signal."
		),

	/** What Jev should look for, in plain language. */
	instructions: z.string().trim().min(1).max(1_000),

	/** Whether content is checked for it. */
	enabled: z.boolean().default(true),

	/** The score on Jev's 0 to 4 evidence scale at which a result becomes a signal. */
	cutoff: z.number().min(0.5).max(MAX_EVIDENCE_SCORE).default(2),

	/** What one signal adds to a score. */
	weight: z.number().int().min(0).max(1_000).default(100),

	/** The lowest Jev confidence at which a signal counts. */
	min_confidence: z.number().min(0).max(1).default(0),

	/** How long a signal counts. */
	expires_after: SignalLifetimeSchema.default("24h"),

	/** Only ask about messages where this holds. Empty asks about every one. */
	ask_when: ScanConditionSchema,

	/** Whether it's asked only when a flow's level asks Jev about a case, never in scans. */
	only_when_asked: z.boolean().default(false),

	/** What it's asked about: messages, members' profiles, or both. */
	reads: z.enum(["messages", "accounts", "both"]).default("messages")
});

/**
 * A list of channels or categories that scanning is limited to, or kept out of.
 */
const ScanChannelsSchema = z
	.array(z.string().regex(/^\d{17,20}$/))
	.max(250)
	.default([]);

/**
 * How much of what surrounds a message Jev is sent. Each default is what was always sent, and
 * none can be raised past double it.
 */
export const ScanContextSchema = z.object({
	/** Earlier messages in the channel. */
	recent_messages: z.number().int().min(0).max(20).default(10),

	/** Messages followed up a chain of replies. */
	reply_chain: z.number().int().min(0).max(6).default(3),

	/** Earlier flagged messages about the same member or channel. */
	earlier_flagged: z.number().int().min(0).max(10).default(5),

	/** The characters sent of each of those messages. */
	characters: z.number().int().min(100).max(1_000).default(500)
});

/**
 * How much of what surrounds a message Jev is sent.
 */
export type ScanContextSettings = z.infer<typeof ScanContextSchema>;

/**
 * The server's Content Analysis settings.
 */
export const ContentAnalysisSchema = z.object({
	/**
	 * Whether content is scanned, which sends it to Jev and OpenAI. Nothing is scanned unless the
	 * module is on too.
	 */
	enabled: z.boolean().default(false),

	/**
	 * Whether media posted without text reuses the answer an identical post got shortly before,
	 * which saves daily scans. A reused answer doesn't consider what surrounds the new post.
	 */
	reuse_results: z.boolean().default(false),

	/**
	 * Whether OpenAI checks images Jev can't, with a lower cutoff than its usual stand-in, and
	 * whether those neither could check are flagged for a moderator.
	 */
	image_backup: z.boolean().default(false),

	/**
	 * How readily text reaches Jev while a server is behind and OpenAI checks it first: lenient
	 * sends more, strict less.
	 */
	gate_sensitivity: z.enum(["lenient", "medium", "strict"]).default("medium"),

	/**
	 * The score of confirmed cases, each halving with age, at which a member's messages are
	 * scanned first.
	 */
	priority_threshold: z.number().min(0.5).max(10).default(2),

	/** The days in which a confirmed case's part of that score halves. */
	priority_half_life_days: z.number().int().min(1).max(60).default(7),

	/**
	 * The share of detection storage the lists of skipped messages may take, in percent. Past it
	 * the oldest are dropped, leaving a daily count.
	 */
	skipped_storage_percent: z.number().int().min(1).max(50).default(25),

	/**
	 * Whether, when more is posted than the server's scans cover, they're shared among channels
	 * and messages picked by risk, instead of taken in turn.
	 */
	sampling: z.boolean().default(false),

	/** Whether an edited message's new text is scanned, which sends content again. */
	rescan_edits: z.boolean().default(false),

	/** Whether a channel that turns heated has its lately passed-over messages scanned after all. */
	rescan_hot_channels: z.boolean().default(false),

	/** The most of one member's messages scanned again in a day. */
	rescans_per_member: z.number().int().min(1).max(100).default(20),

	/** The only channels and categories scanned. Empty scans every channel. */
	include_channels: ScanChannelsSchema,

	/** Channels and categories never scanned, even inside an included category. */
	exclude_channels: ScanChannelsSchema,

	/** Roles whose members' messages are never scanned or sent as context. */
	immune_roles: z
		.array(z.string().regex(/^\d{17,20}$/))
		.max(25)
		.default([]),

	/** How much of what surrounds a message Jev is sent. */
	context: ScanContextSchema.prefault({}),

	/** Only read media on messages where this holds. Empty reads all media. */
	media_when: ScanConditionSchema,

	/** The built-in check for blocked terms spelled to get past a filter. */
	filter_bypass: FilterBypassSchema.prefault({}),

	/** The server's own checks. Signals past the tier's limit stay saved but paused. */
	custom_signals: z
		.array(CustomSignalSchema)
		.max(limitCeiling("custom_signals"))
		.refine(
			signals => new Set(signals.map(signal => signal.id)).size === signals.length,
			"Give every custom signal its own ID."
		)
		.refine(
			signals =>
				new Set(signals.map(signal => comparableName(signal.name))).size ===
				signals.length,
			"Give every custom signal its own name."
		)
		.refine(
			signals =>
				signals.every(signal => !signal.only_when_asked || signal.reads !== "accounts"),
			"A signal asked only when a flow asks is asked about messages, so it must read them."
		)
		.default([])
});

/**
 * Compares names the way a person would: without case or look-alike character forms.
 *
 * @param name The name.
 * @returns The form to compare.
 */
function comparableName(name: string): string {
	return name.normalize("NFKC").toLowerCase();
}

/**
 * A plugin app's ID: one the instance's operator registered, or `own.` and a name for a server's
 * own app. No app can take Repaint's own names.
 */
export const PluginAppIdSchema = z
	.string()
	.regex(
		/^(?:own\.)?[a-z][a-z0-9_]{1,31}$/,
		"Use up to 32 lowercase letters, digits, or _, with own. before a server's own app."
	)
	.refine(id => id !== "repaint" && id !== "own", "That name is Repaint's.");

/**
 * What follows an app's ID in its kinds' names.
 */
export const PluginKindNameSchema = z.string().regex(/^[a-z0-9_]{1,40}$/);

/**
 * A plugin kind a server turned on, as it counts there. Being listed is what turns it on.
 */
const PluginKindSettingsSchema = z.object({
	/** The kind, the app's ID and a name. */
	kind: SignalKindSchema,

	/** The name moderators see, as it was when the kind was turned on. */
	label: z.string().trim().min(1).max(60),

	/** What one signal adds to a score. */
	weight: z.number().int().min(0).max(1_000),

	/** The lowest confidence at which a signal counts. */
	min_confidence: z.number().min(0).max(1).default(0),

	/** How long a signal counts. */
	expires_after: SignalLifetimeSchema.default("14d")
});

/**
 * An app a server connected, and the kinds of its signals that count there.
 */
const PluginAppSettingsSchema = z
	.object({
		/** The app. */
		id: PluginAppIdSchema,

		/** A server's own app's name. A registered app is named by the instance. */
		name: z.string().trim().min(1).max(40).nullable().default(null),

		/** The kinds turned on. */
		kinds: z
			.array(PluginKindSettingsSchema)
			.max(30)
			.refine(
				kinds => new Set(kinds.map(kind => kind.kind)).size === kinds.length,
				"Turn each kind on once."
			)
			.default([])
	})
	.superRefine((app, context) => {
		if (app.id.startsWith("own.") !== (app.name !== null))
			context.addIssue({
				code: "custom",
				message: "Name a server's own app, and no other.",
				path: ["name"]
			});

		for (const [index, kind] of app.kinds.entries())
			if (
				!kind.kind.startsWith(`${app.id}.`) ||
				!PluginKindNameSchema.safeParse(kind.kind.slice(app.id.length + 1)).success
			)
				context.addIssue({
					code: "custom",
					message: "A kind belongs to the app it's listed under.",
					path: ["kinds", index, "kind"]
				});
	});

/**
 * The plugin apps a server connected.
 */
const PluginSettingsSchema = z.object({
	/** How long an app may be quiet before cases opened meanwhile note it as not checked. */
	quiet_after_minutes: z.number().int().min(5).max(1_440).default(15),

	/** The apps. Those past the tier's limit stay saved but paused. */
	apps: z
		.array(PluginAppSettingsSchema)
		.max(limitCeiling("plugin_apps"))
		.refine(
			apps => new Set(apps.map(app => app.id)).size === apps.length,
			"Connect each app once."
		)
		.default([])
});

/**
 * A server's settings for one signal kind. A null value keeps the kind's own default.
 */
export const SignalKindSettingsSchema = z.object({
	/** Whether the server's flows receive this kind. A disabled kind is still stored. */
	enabled: z.boolean().default(true),

	/** What one signal of this kind adds to a score. */
	weight: z.number().int().min(0).max(1_000).nullable().default(null),

	/** The lowest producer confidence at which a signal counts. */
	min_confidence: z.number().min(0).max(1).nullable().default(null),

	/** How long a signal of this kind counts. */
	expires_after: SignalLifetimeSchema.nullable().default(null)
});

/**
 * What a flow does once a case's score reaches a minimum.
 */
export const DetectionLevelSchema = z.object({
	/** The lowest score the level applies to. */
	min_score: z.number().int().min(1).max(100_000),

	/** Whether the level acts and closes the case by itself, or waits for a moderator. */
	review: z.enum(["automatic", "manual"]).default("manual"),

	/** What the level does, read once when a case first reaches it. */
	steps: FlowStepListSchema.default([])
});

/**
 * One flow: which signals it listens to, when it opens cases, and what its levels' steps do with
 * them.
 */
export const DetectionFlowSchema = z
	.object({
		/** A stable identifier. Cases keep it, so changing it starts the flow over. */
		id: z
			.string()
			.regex(
				/^[a-z0-9][a-z0-9_-]{0,31}$/,
				"Use up to 32 lowercase letters, digits, - or _."
			),

		/** The name shown on cases. */
		name: z.string().trim().min(1).max(80),

		/** Whether the flow evaluates signals. */
		enabled: z.boolean().default(true),

		/** The signals the flow receives: every one from a listed source, plus listed kinds. */
		listens: z
			.object({
				sources: z.array(z.enum(SignalSource)).max(4).default([]),
				kinds: z.array(SignalKindSchema).max(100).default([])
			})
			.prefault({}),

		/** Whether a message's signals gather in a case about its author, or one per message. */
		case_subject: z.enum(["member", "signal"]).default("member"),

		/** The score a case needs to open. */
		threshold: z.number().int().min(1).max(10_000).default(100),

		/** The weight that makes one signal enough to open a case, however few kinds count. */
		strong_weight: z.number().int().min(1).max(1_000).default(60),

		/**
		 * How many different kinds open a case without a strong signal. At 1, one weak signal
		 * opens a case once it reaches the threshold.
		 */
		min_kinds: z.number().int().min(1).max(10).default(2),

		/** How much the score must rise past a band to alert again. */
		band_width: z.number().int().min(1).max(10_000).default(50),

		/** What runs as the flow reads a signal, before it counts. */
		on_signal: FlowStepListSchema.default([]),

		/** What runs when a moderator gives a verdict. It can only notify and log. */
		on_review: z
			.object({
				confirmed: FlowStepListSchema.default([]),
				false_positive: FlowStepListSchema.default([])
			})
			.prefault({}),

		/** Score levels in ascending order. A score no level covers waits for review. */
		levels: z.array(DetectionLevelSchema).max(10).default([]),

		/** What automatic levels require of the signals. */
		safety: z
			.object({
				/** The lowest confidence a signal needs to justify an automatic action. */
				min_action_confidence: z.number().min(0).max(1).default(0.5),

				/** Whether results from a fallback model may justify an automatic action. */
				act_on_fallback: z.boolean().default(false)
			})
			.prefault({}),

		/** What happens to a new case while the server is at its open case limit. */
		overflow: z.enum(["refuse", "expire_oldest", "close_automatically"]).default("refuse")
	})
	.superRefine((flow, context) => {
		if (!flow.listens.sources.length && !flow.listens.kinds.length)
			context.addIssue({
				code: "custom",
				path: ["listens"],
				message: "Choose at least one source or signal kind."
			});

		for (const diagnostic of analyzeFlow(flow).diagnostics)
			context.addIssue({
				code: "custom",
				path: [...diagnostic.path],
				message: diagnostic.message
			});

		let previous = 0;

		for (const [index, level] of flow.levels.entries()) {
			const path = ["levels", index, "min_score"];

			if (level.min_score < flow.threshold)
				context.addIssue({
					code: "custom",
					path,
					message: "A level can't start below the flow's threshold."
				});
			else if (level.min_score <= previous)
				context.addIssue({
					code: "custom",
					path,
					message: "List levels from the lowest score to the highest."
				});

			previous = level.min_score;
		}
	});

/**
 * The server's anomaly detection settings.
 */
export const DetectionConfigSchema = z.object({
	/**
	 * Whether the server uses anomaly detection. While it's off, nothing new is accepted or
	 * evaluated. Data already stored still expires, and cases can still be reviewed.
	 */
	enabled: z.boolean().default(false),

	/**
	 * The roles whose members may review cases. Server admins always may. This only covers
	 * detection cases: reviewing reports and ban requests has its own roles.
	 */
	reviewer_roles: z.array(z.string().regex(/^\d{17,20}$/)).default([]),

	/**
	 * How long after an automatic punishment, by detection or automod, a flow doesn't punish the
	 * member again unless more severely, in milliseconds. At 0 nothing is left out.
	 */
	punishment_cooldown_ms: z.number().int().min(0).max(3_600_000).default(60_000),

	/**
	 * How many days each flow's case figures are kept by the day, for the Statistics page, after
	 * the cases are cleaned up. At 0 none are kept.
	 */
	statistics_days: z.number().int().min(0).max(730).default(365),

	/** Apps that send signals through the Plugin API, and which of their kinds count. */
	plugins: PluginSettingsSchema.prefault({}),

	/** Where cases are posted for moderators, and who's mentioned. */
	alerts: z
		.object({
			/**
			 * A webhook Repaint created in an age-restricted channel: the one place flagged content
			 * is posted or linked. Media is scanned only while one is set.
			 */
			webhook: LogWebhookSchema.nullable().default(null),

			/** Roles mentioned when a case opens, and again as `mention_again` says. */
			mention_roles: z
				.array(z.string().regex(/^\d{17,20}$/))
				.max(10)
				.default([]),

			/**
			 * When an open case mentions its roles again, with a short note under its alert: never,
			 * when a flow escalates it, or also when its score climbs a band, at most every 10
			 * minutes. The alert itself is always edited in place.
			 */
			mention_again: z.enum(["never", "escalation", "band"]).default("never")
		})
		.prefault({}),

	/** Content scanning and the server's custom signals. */
	content_analysis: ContentAnalysisSchema.prefault({}),

	/** Whether members' reports also send a signal to the flows that listen for reports. */
	report_signals: z.boolean().default(false),

	/** The server's Risk Analysis checks. */
	risk_analysis: RiskSettingsSchema.prefault({}),

	/** Which parts of members' profiles are read, each with its own switch. */
	account_content: AccountContentSchema.prefault({}),

	/** Patterns that read messages naming two accounts, and keep them as linked. */
	alt_patterns: AltPatternListSchema,

	/** When the moderation dashboard's Live page marks a channel as hot, by its signals lately. */
	live: z
		.object({
			/** Signals in 5 minutes that make a channel hot. */
			hot_signals_5m: z.number().int().min(1).max(1_000).default(2),

			/** Signals in 15 minutes that make a channel hot. */
			hot_signals_15m: z.number().int().min(1).max(1_000).default(5)
		})
		.prefault({}),

	/** Settings per signal kind. A kind without an entry uses its defaults. */
	signals: z
		.record(SignalKindSchema, SignalKindSettingsSchema)
		.refine(
			signals => Object.keys(signals).length <= MAX_SIGNAL_KIND_SETTINGS,
			`Configure at most ${MAX_SIGNAL_KIND_SETTINGS} signal kinds.`
		)
		.refine(
			signals =>
				!Object.keys(signals).some(kind => kind.startsWith(CUSTOM_SIGNAL_KIND_PREFIX)),
			"Change a custom signal's weight and limits on the signal itself."
		)
		.default({}),

	/** The server's flows. Flows past the tier's limit stay saved but paused. */
	flows: z
		.array(DetectionFlowSchema)
		.max(limitCeiling("detection_flows"))
		.refine(
			flows => new Set(flows.map(flow => flow.id)).size === flows.length,
			"Give every flow its own ID."
		)
		.superRefine((flows, context) => {
			for (const problem of routeProblems(flows))
				context.addIssue({
					code: "custom",
					path: [...problem.path],
					message: problem.message
				});
		})
		.default([])
});

/** The server's anomaly detection settings. */
export type DetectionConfig = Immutable<z.output<typeof DetectionConfigSchema>>;

/** One of a server's own checks. */
export type CustomSignal = Immutable<z.output<typeof CustomSignalSchema>>;

/** The settings of the built-in Filter bypass check. */
export type FilterBypassSettings = Immutable<z.output<typeof FilterBypassSchema>>;

/** A server's settings for one signal kind. */
export type SignalKindSettings = Immutable<z.output<typeof SignalKindSettingsSchema>>;

/** One flow's rules. */
export type DetectionFlow = Immutable<z.output<typeof DetectionFlowSchema>>;

/** What a flow does once a score reaches a minimum. */
export type DetectionLevel = Immutable<z.output<typeof DetectionLevelSchema>>;

/** One configured action. */
export type DetectionActionConfig = Immutable<z.output<typeof DetectionActionConfigSchema>>;

/** What happens to a new case while the queue is full. */
export type DetectionOverflowRule = DetectionFlow["overflow"];
