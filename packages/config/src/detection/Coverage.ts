import { DetectionGapReason } from "@repaint/database";

/**
 * An input a check couldn't read.
 */
export interface CoverageGap {
	/** What couldn't be read, such as `message_media`. */
	readonly input: string;

	/** Why it couldn't be read. */
	readonly reason: DetectionGapReason;
}

/**
 * Whether a check read everything it needed. A partial check names each gap, so nothing treats a
 * missing input as evidence that nothing was wrong.
 */
export type Coverage =
	| { readonly type: "complete" }
	| { readonly type: "partial"; readonly gaps: readonly [CoverageGap, ...CoverageGap[]] };

/**
 * What a check established: it found something, it read everything and found nothing, or it found
 * nothing in the part it could read.
 */
export type CheckOutcome = "flagged" | "clean" | "incomplete";

/**
 * Coverage without gaps.
 */
export const COMPLETE_COVERAGE: Coverage = { type: "complete" };

/**
 * How each reason reads after "not checked".
 */
const REASON_DESCRIPTIONS: Readonly<Record<DetectionGapReason, string>> = {
	[DetectionGapReason.Timeout]: "timed out",
	[DetectionGapReason.Unavailable]: "unavailable",
	[DetectionGapReason.MissingPermission]: "missing permission",
	[DetectionGapReason.OverBudget]: "over budget",
	[DetectionGapReason.Unsupported]: "unsupported",
	[DetectionGapReason.StorageFull]: "storage full",
	[DetectionGapReason.Failed]: "failed",
	[DetectionGapReason.Conditional]: "left out by a condition",
	[DetectionGapReason.NotEscalated]: "not passed on by OpenAI's check",
	[DetectionGapReason.SampledOut]: "left out by sampling"
};

/**
 * Builds coverage from the gaps a check ran with, naming each input and reason once.
 *
 * @param gaps The gaps, possibly repeated.
 * @returns Complete coverage when there are none, or partial coverage naming them.
 */
export function coverageOf(gaps: readonly CoverageGap[]): Coverage {
	const unique = new Map(
		gaps.map(gap => [`${gap.input}:${gap.reason}`, { input: gap.input, reason: gap.reason }])
	);
	const [first, ...rest] = unique.values();

	return first ? { type: "partial", gaps: [first, ...rest] } : COMPLETE_COVERAGE;
}

/**
 * Gets a coverage's gaps.
 *
 * @param coverage The coverage.
 * @returns The gaps, or none when it's complete.
 */
export function coverageGaps(coverage: Coverage): readonly CoverageGap[] {
	return coverage.type === "partial" ? coverage.gaps : [];
}

/**
 * Combines independent checks. A gap in any of them leaves the result partial.
 *
 * @param coverages Each check's coverage.
 * @returns The combined coverage.
 */
export function mergeCoverage(coverages: readonly Coverage[]): Coverage {
	return coverageOf(coverages.flatMap(coverageGaps));
}

/**
 * Describes what wasn't checked, for the places that show a case.
 *
 * @param coverage The coverage.
 * @returns A line such as "Not checked: message media (timed out)", or null when complete.
 */
export function describeCoverage(coverage: Coverage): string | null {
	if (coverage.type === "complete") return null;

	const gaps = coverage.gaps.map(
		gap => `${gap.input.replaceAll(/[_.]/g, " ")} (${REASON_DESCRIPTIONS[gap.reason]})`
	);

	return `Not checked: ${gaps.join(", ")}`;
}

/**
 * Decides what a check established. It's only clean when it found nothing and read everything.
 *
 * @param signalCount How many signals the check produced.
 * @param coverage What the check could read.
 * @returns The outcome.
 */
export function checkOutcome(signalCount: number, coverage: Coverage): CheckOutcome {
	if (signalCount > 0) return "flagged";

	return coverage.type === "complete" ? "clean" : "incomplete";
}
