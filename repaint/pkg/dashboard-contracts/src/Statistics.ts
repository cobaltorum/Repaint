import { z } from "zod";

import type { DashboardPerson } from "./Cases.js";

/**
 * The periods the Statistics page shows, in days.
 */
export const STATISTICS_PERIODS = [7, 30, 90] as const;

/**
 * A period the Statistics page shows, in days.
 */
export const DashboardStatisticsDays = z.union([z.literal(7), z.literal(30), z.literal(90)]);

/**
 * A period the Statistics page shows, in days.
 */
export type DashboardStatisticsDays = z.infer<typeof DashboardStatisticsDays>;

/**
 * How soon moderators decided on cases, the soonest first, matching the bands the bot counts.
 */
export const REVIEW_BAND_LABELS = [
	"under 15 minutes",
	"under 1 hour",
	"under 6 hours",
	"under 1 day",
	"under 3 days",
	"3 days or more"
] as const;

/**
 * One flow's cases over the period.
 */
export interface DashboardFlowStatistics {
	/** The flow. */
	readonly flowId: string;

	/** Its name now, or when last counted if it was removed. */
	readonly name: string;

	/** Whether the flow is gone from the settings. */
	readonly isRemoved: boolean;

	/** Cases opened. */
	readonly opened: number;

	/** Cases closed without a moderator's verdict. */
	readonly closedByItself: number;

	/** Cases a moderator confirmed. */
	readonly confirmed: number;

	/** Cases a moderator called a false positive. */
	readonly falsePositive: number;

	/** Cases that ran out. */
	readonly expired: number;

	/** Cases moved to another flow. */
	readonly moved: number;

	/** Verdicts by how soon they came, in the order of {@link REVIEW_BAND_LABELS}. */
	readonly reviewed: readonly number[];
}

/**
 * How one signal kind fared in the cases moderators decided on.
 */
export interface DashboardKindStatistics {
	/** The kind. */
	readonly kind: string;

	/** Its name. */
	readonly label: string;

	/** Confirmed cases that held it. */
	readonly confirmed: number;

	/** False positives that held it. */
	readonly falsePositive: number;
}

/**
 * How what was made on one UTC day stands now.
 */
export interface DashboardStatisticsDay {
	/** The day, such as "2026-12-04". */
	readonly day: string;

	/** Upheld or accepted. */
	readonly upheld: number;

	/** Not upheld, or denied. */
	readonly notUpheld: number;

	/** Closed without a moderator. */
	readonly byItself: number;

	/** Still waiting. */
	readonly waiting: number;
}

/**
 * How the reports or ban requests made in the period stand now.
 */
export interface DashboardOutcomeStatistics {
	/** How many were made. */
	readonly total: number;

	/** Upheld or accepted. */
	readonly upheld: number;

	/** Not upheld, or denied. */
	readonly notUpheld: number;

	/** Closed without a moderator. */
	readonly byItself: number;

	/** Still waiting. */
	readonly waiting: number;

	/** The median time to a moderator's decision, or null without one. */
	readonly medianReviewMs: number | null;

	/** Each day of the period. */
	readonly days: readonly DashboardStatisticsDay[];
}

/**
 * The reports made in the period.
 */
export interface DashboardReportStatistics extends DashboardOutcomeStatistics {
	/** Why reports closed without a moderator, the commonest first. */
	readonly automatic: readonly { readonly reason: string; readonly count: number }[];

	/** Who reported most. */
	readonly reporters: readonly {
		readonly person: DashboardPerson;
		readonly reports: number;
		readonly upheld: number;
		readonly notUpheld: number;
	}[];

	/** Who was reported most. */
	readonly reported: readonly {
		readonly person: DashboardPerson;
		readonly reports: number;
		readonly upheld: number;
	}[];
}

/**
 * What one moderator decided in the period.
 */
export interface DashboardModeratorStatistics {
	/** The moderator. */
	readonly person: DashboardPerson;

	/** Reports they upheld. */
	readonly reportsUpheld: number;

	/** Reports they didn't uphold. */
	readonly reportsNotUpheld: number;

	/** Ban requests they accepted. */
	readonly banRequestsAccepted: number;

	/** Ban requests they denied. */
	readonly banRequestsDenied: number;
}

/**
 * The Statistics page's figures.
 */
export interface DashboardStatistics {
	/** The period, in days. */
	readonly days: DashboardStatisticsDays;

	/** How many days of flow totals the server keeps. */
	readonly keptDays: number;

	/** Each flow's cases, the most opened first. */
	readonly flows: readonly DashboardFlowStatistics[];

	/** Each signal kind in decided cases, the most decided first. */
	readonly kinds: readonly DashboardKindStatistics[];

	/** The reports. */
	readonly reports: DashboardReportStatistics;

	/** The ban requests. */
	readonly banRequests: DashboardOutcomeStatistics;

	/** What each moderator decided, by name, or null for a viewer without settings access. */
	readonly moderators: readonly DashboardModeratorStatistics[] | null;
}

/**
 * Finds the share of decided cases that were false positives.
 *
 * @param figures The confirmed and false positive counts.
 * @returns The share, from 0 to 1, or null when none was decided.
 */
export function falsePositiveShare(figures: {
	readonly confirmed: number;
	readonly falsePositive: number;
}): number | null {
	const decided = figures.confirmed + figures.falsePositive;

	return decided ? figures.falsePositive / decided : null;
}

/**
 * Finds the band the median verdict came in.
 *
 * @param reviewed Verdicts by band.
 * @returns The band's label, or null without verdicts.
 */
export function typicalReview(reviewed: readonly number[]): string | null {
	const total = reviewed.reduce((sum, count) => sum + count, 0);
	let seen = 0;

	for (const [index, count] of reviewed.entries()) {
		seen += count;

		if (total && seen * 2 >= total) return REVIEW_BAND_LABELS[index] ?? null;
	}

	return null;
}
