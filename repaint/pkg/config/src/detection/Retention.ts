import { MAX_EVIDENCE_CONTENT_DAYS } from "../Tiers.js";

/**
 * The share of the detection quota up to which new signals keep their content.
 */
const CONTENT_ADMISSION_SHARE = 0.9;

/**
 * The times before which detection data is past its retention.
 */
export interface RetentionCutoffs {
	/** Signals created before this that no case used are deleted, as are coverage gaps. */
	readonly records: Date;

	/** Signals created before this lose their content once no open case holds them. */
	readonly content: Date;
}

/**
 * Whether a new signal fits in the detection quota.
 *
 * - `full`: it's stored as it is.
 * - `without_content`: the quota is nearly used up, so only its details are stored.
 * - `refused`: it doesn't fit.
 */
export type SignalAdmission = "full" | "without_content" | "refused";

/**
 * Gets the retention cutoffs for a tier's signal retention.
 *
 * @param now The current time.
 * @param retentionDays The tier's signal retention, in days.
 * @returns The cutoffs. Content never outlives the cap, however long the tier keeps signals.
 */
export function retentionCutoffs(now: Date, retentionDays: number): RetentionCutoffs {
	const daysAgo = (days: number): Date => new Date(now.getTime() - days * 86_400_000);

	return {
		records: daysAgo(retentionDays),
		content: daysAgo(Math.min(retentionDays, MAX_EVIDENCE_CONTENT_DAYS))
	};
}

/**
 * Decides whether a new signal fits the detection quota. Near the end of the quota, signals are
 * stored without their content, so flows keep working.
 *
 * @param data The usage, the quota, and the signal's size.
 * @returns How the signal can be stored.
 */
export function admitSignal(data: {
	/** The bytes the detection store uses. */
	readonly usedBytes: number;

	/** The tier's detection quota. */
	readonly quotaBytes: number;

	/** The signal's size with its content. */
	readonly bytes: number;

	/** How much of that size is content. */
	readonly contentBytes: number;
}): SignalAdmission {
	const { usedBytes, quotaBytes, bytes, contentBytes } = data;
	const fits = (size: number): boolean => usedBytes + size <= quotaBytes;
	const keepsContent =
		contentBytes === 0 || usedBytes + bytes <= quotaBytes * CONTENT_ADMISSION_SHARE;

	if (keepsContent && fits(bytes)) return "full";
	if (contentBytes > 0 && fits(bytes - contentBytes)) return "without_content";

	return "refused";
}
