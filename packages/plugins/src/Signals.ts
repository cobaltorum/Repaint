import { z } from "zod";

/**
 * The most signals and gaps one request holds together.
 */
export const MAX_BATCH = 50;

/**
 * Why an app couldn't make a check.
 */
export const PLUGIN_GAP_REASONS = [
	"timeout",
	"unavailable",
	"unsupported",
	"over_budget",
	"missing_permission",
	"failed"
] as const;

/**
 * A member's ID.
 */
const MemberSchema = z.string().regex(/^\d{17,20}$/);

/**
 * What a check that couldn't be made holds.
 */
const GAP_SHAPE = {
	/** What wasn't checked, in a word of the app's own. Left out, the app as a whole. */
	input: z
		.string()
		.regex(/^[a-z0-9_]{1,20}$/)
		.optional(),

	/** Why. */
	reason: z.enum(PLUGIN_GAP_REASONS)
};

/**
 * A signal about a member, as an app sends it.
 */
export const PluginSignalSchema = z.strictObject({
	/** The kind. */
	kind: z.string().max(100),

	/** The version of the kind the evidence is written for. */
	version: z.number().int().min(1).max(10_000),

	/** The member it's about. */
	member: MemberSchema,

	/** How sure the app is. */
	confidence: z.number().min(0).max(1).default(1),

	/** The kind's declared fields. Others are dropped. */
	evidence: z.record(z.string(), z.unknown()).default({}),

	/** Other members the signal points at. */
	related: z.array(MemberSchema).max(10).default([]),

	/** When it was seen. */
	observed_at: z.iso.datetime({ offset: true }).optional(),

	/** When it stops counting, where sooner than the kind's own lifetime. */
	expires_at: z.iso.datetime({ offset: true }).optional(),

	/** The same across retries of one observation, so it never counts twice. */
	key: z.string().min(1).max(200),

	/** What the app couldn't check while making it. */
	gaps: z.array(z.strictObject(GAP_SHAPE)).max(10).default([])
});

/**
 * A signal about a member, as an app sends it.
 */
export type PluginSignal = z.input<typeof PluginSignalSchema>;

/**
 * A check that couldn't be made, where it produced no signal.
 */
export const PluginGapSchema = z.strictObject({
	...GAP_SHAPE,

	/** The member it was about. */
	member: MemberSchema,

	/** When it was tried. */
	observed_at: z.iso.datetime({ offset: true }).optional()
});

/**
 * A check that couldn't be made, where it produced no signal.
 */
export type PluginGap = z.input<typeof PluginGapSchema>;

/**
 * What one request to `POST /v1/signals` holds.
 */
export const PluginBatchSchema = z
	.strictObject({
		signals: z.array(PluginSignalSchema).max(MAX_BATCH).default([]),
		gaps: z.array(PluginGapSchema).max(MAX_BATCH).default([])
	})
	.refine(batch => {
		const total = batch.signals.length + batch.gaps.length;

		return total > 0 && total <= MAX_BATCH;
	}, `Send between 1 and ${MAX_BATCH} signals and gaps.`);

/**
 * What one request to `POST /v1/signals` holds.
 */
export type PluginBatch = z.output<typeof PluginBatchSchema>;

/**
 * What became of one signal.
 */
export interface PluginSignalOutcome {
	/** The signal's retry key. */
	readonly key: string;

	/**
	 * `stored`, or `duplicate` for one already stored; `rejected` for one that isn't valid here,
	 * which sending again won't change; `refused` where the server's storage is full; and
	 * `disabled` while its AI Auto Moderation is off.
	 */
	readonly status: "stored" | "duplicate" | "rejected" | "refused" | "disabled";

	/** Why it was rejected. */
	readonly reason?: string;
}

/**
 * The answer to `POST /v1/signals`.
 */
export interface PluginSignalsAccepted {
	/** Each signal, in the order sent. */
	readonly signals: readonly PluginSignalOutcome[];

	/** How many reported gaps were taken. */
	readonly gaps: number;
}

/**
 * The answer to `POST /v1/heartbeat`.
 */
export interface PluginHeartbeat {
	/** That the app was heard. */
	readonly heard: true;
}

/**
 * Reads what's wrong with a batch, a line a problem.
 *
 * @param error The validation error.
 * @returns The problems, at most 20.
 */
export function batchProblems(error: z.ZodError): string[] {
	return error.issues
		.slice(0, 20)
		.map(issue => `${issue.path.join(".") || "batch"}: ${issue.message}`.slice(0, 300));
}
