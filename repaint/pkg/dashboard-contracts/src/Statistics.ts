import { z } from "zod";

import type { DashboardAuditAction } from "./Audit.js";
import type { DashboardPerson } from "./Cases.js";

/**
 * The periods the Statistics page shows, in days.
 */
export const STATISTICS_PERIODS = [7, 30, 90, 365] as const;

/**
 * A period the Statistics page shows, in days.
 */
export const DashboardStatisticsDays = z.literal(STATISTICS_PERIODS);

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
 * The moderation actions counted each day, by the audit log's codes, as the page titles them.
 */
export const MODERATION_ACTION_LABELS = {
	warn: "Warnings",
	mute: "Mutes",
	kick: "Kicks",
	ban: "Bans",
	unmute: "Unmutes",
	unban: "Unbans",
	infraction_deleted: "Infractions deleted",
	report_resolved: "Reports upheld",
	report_disregarded: "Reports not upheld",
	ban_request_accepted: "Ban requests accepted",
	ban_request_denied: "Ban requests denied",
	ban_request_disregarded: "Ban requests disregarded"
} as const satisfies Partial<Record<DashboardAuditAction, string>>;

/**
 * A moderation action counted each day.
 */
export type DashboardModerationAction = keyof typeof MODERATION_ACTION_LABELS;

/**
 * How counted actions came about, as the page names it.
 */
export const MODERATION_SOURCE_LABELS = {
	Moderator: "Through Repaint",
	Native: "In Discord",
	Automatic: "Automatic"
} as const;

/**
 * How a counted action came about.
 */
export type DashboardModerationSource = keyof typeof MODERATION_SOURCE_LABELS;

/**
 * What one moderator did in the period in one way, or everything that was automatic.
 */
export interface DashboardModerationStatistics {
	/** The moderator, or null for automatic actions. */
	readonly person: DashboardPerson | null;

	/** How it came about. */
	readonly source: DashboardModerationSource;

	/** How often they took each action. One they didn't take is missing. */
	readonly counts: Readonly<Partial<Record<DashboardModerationAction, number>>>;
}

/**
 * The Statistics page's figures.
 */
export interface DashboardStatistics {
	/** The period, in days. */
	readonly days: DashboardStatisticsDays;

	/** How many days of daily totals the server keeps. */
	readonly keptDays: number;

	/** Each flow's cases, the most opened first. */
	readonly flows: readonly DashboardFlowStatistics[];

	/** Each signal kind in decided cases, the most decided first. */
	readonly kinds: readonly DashboardKindStatistics[];

	/** The reports. */
	readonly reports: DashboardReportStatistics;

	/** The ban requests. */
	readonly banRequests: DashboardOutcomeStatistics;

	/** What was done, the most active first, or null for a viewer without settings access. */
	readonly moderation: readonly DashboardModerationStatistics[] | null;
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
