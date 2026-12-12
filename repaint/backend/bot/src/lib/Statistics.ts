import {
	BanRequestStatus,
	DB,
	MessageReportAutoReason,
	MessageReportStatus
} from "@repaint/database";
import {
	DashboardFlowStatistics,
	DashboardOutcomeStatistics,
	DashboardStatisticsDay,
	DashboardPerson,
	rpcRequestStatistics
} from "@repaint/dashboard-contracts";
import { Kysely, RawBuilder, sql } from "kysely";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { REVIEW_BAND_COLUMNS } from "@lib/detection/Totals.js";
import { DashboardContext } from "@lib/Dashboard.js";
import { database } from "@root/Runtime.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { createLookups } from "./detection/managers/Dashboard.js";

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * How many reporters and reported members are ranked.
 */
export const RANKED_PEOPLE = 10;

/**
 * The most moderators listed.
 */
const MAX_MODERATORS = 100;

/**
 * Why reports closed without a moderator, as the page says it.
 */
const AUTOMATIC_REASONS: Readonly<Record<MessageReportAutoReason, string>> = {
	[MessageReportAutoReason.AuthorBanned]: "Its author was banned",
	[MessageReportAutoReason.MessageDeleted]: "Its message was deleted",
	[MessageReportAutoReason.Expired]: "Nobody reviewed it in time"
};

/**
 * The UTC days a period covers, today last.
 */
export interface Period {
	/** The start of its first day. */
	readonly since: Date;

	/** Its days, such as "2026-12-04", the oldest first. */
	readonly days: readonly string[];
}

/**
 * A flow's figures before they're matched to the settings.
 */
export type FlowFigures = Omit<DashboardFlowStatistics, "isRemoved">;

/**
 * A signal kind's figures before it's named.
 */
export interface KindFigures {
	/** The kind. */
	readonly kind: string;

	/** Confirmed cases that held it. */
	readonly confirmed: number;

	/** False positives that held it. */
	readonly falsePositive: number;
}

/**
 * The reports' figures before people are named.
 */
export type ReportFigures = DashboardOutcomeStatistics & {
	/** Why reports closed without a moderator. */
	readonly automatic: readonly { readonly reason: string; readonly count: number }[];

	/** Who reported most. */
	readonly reporters: readonly {
		readonly userId: string;
		readonly reports: number;
		readonly upheld: number;
		readonly notUpheld: number;
	}[];

	/** Who was reported most. */
	readonly reported: readonly {
		readonly userId: string;
		readonly reports: number;
		readonly upheld: number;
	}[];
};

/**
 * A moderator's decisions before they're named.
 */
export interface ModeratorFigures {
	/** The moderator. */
	readonly userId: string;

	/** Reports they upheld. */
	reportsUpheld: number;

	/** Reports they didn't uphold. */
	reportsNotUpheld: number;

	/** Ban requests they accepted. */
	banRequestsAccepted: number;

	/** Ban requests they denied. */
	banRequestsDenied: number;
}

/**
 * Counts of one outcome on one day.
 */
interface DayRow {
	/** The day. */
	readonly day: string;

	/** The outcome. */
	readonly outcome: keyof Omit<DashboardStatisticsDay, "day">;

	/** How many. */
	readonly count: string;
}

/**
 * Finds the UTC days of a period ending today.
 *
 * @param now The time.
 * @param days How many days.
 * @returns The period.
 */
export function periodOf(now: Date, days: number): Period {
	const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
	const since = new Date(today - (days - 1) * DAY_MS);

	return {
		since,
		days: Array.from({ length: days }, (_, index) =>
			new Date(since.getTime() + index * DAY_MS).toISOString().slice(0, 10)
		)
	};
}

/**
 * Adds up each flow's daily totals over a period.
 *
 * @param database The database.
 * @param guildId The server.
 * @param period The period.
 * @returns The flows, the most opened first.
 */
export async function readFlowFigures(
	database: Kysely<DB>,
	guildId: string,
	period: Period
): Promise<FlowFigures[]> {
	const rows = await database
		.selectFrom("DetectionFlowDay")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("day", ">=", period.days[0] ?? "")
		.orderBy("day")
		.execute();
	const flows = new Map<string, FlowFigures>();

	for (const row of rows) {
		const sum = flows.get(row.flow_id);

		// The newest day's name wins, as the rows come oldest first.
		flows.set(row.flow_id, {
			flowId: row.flow_id,
			name: row.flow_name,
			opened: (sum?.opened ?? 0) + row.opened,
			closedByItself: (sum?.closedByItself ?? 0) + row.closed_by_itself,
			confirmed: (sum?.confirmed ?? 0) + row.confirmed,
			falsePositive: (sum?.falsePositive ?? 0) + row.false_positive,
			expired: (sum?.expired ?? 0) + row.expired,
			moved: (sum?.moved ?? 0) + row.moved,
			reviewed: REVIEW_BAND_COLUMNS.map(
				(column, index) => (sum?.reviewed[index] ?? 0) + row[column]
			)
		});
	}

	return [...flows.values()].sort((first, second) => second.opened - first.opened);
}

/**
 * Adds up each signal kind's verdicts over a period.
 *
 * @param database The database.
 * @param guildId The server.
 * @param period The period.
 * @returns The kinds, the most decided first.
 */
export async function readKindFigures(
	database: Kysely<DB>,
	guildId: string,
	period: Period
): Promise<KindFigures[]> {
	const rows = await database
		.selectFrom("DetectionKindDay")
		.select(eb => [
			"kind",
			eb.fn.sum<string>("confirmed").as("confirmed"),
			eb.fn.sum<string>("false_positive").as("false_positive")
		])
		.where("guild_id", "=", guildId)
		.where("day", ">=", period.days[0] ?? "")
		.groupBy("kind")
		.execute();

	return rows
		.map(row => ({
			kind: row.kind,
			confirmed: Number(row.confirmed),
			falsePositive: Number(row.false_positive)
		}))
		.sort(
			(first, second) =>
				second.confirmed +
				second.falsePositive -
				(first.confirmed + first.falsePositive)
		);
}

/**
 * Reads how the reports made in a period stand, and who made and drew them.
 *
 * @param database The database.
 * @param guildId The server.
 * @param period The period.
 * @returns The figures.
 */
export async function readReportFigures(
	database: Kysely<DB>,
	guildId: string,
	period: Period
): Promise<ReportFigures> {
	const reports = () =>
		database
			.selectFrom("MessageReport")
			.where("guild_id", "=", guildId)
			.where("reported_at", ">=", period.since);
	const upheld = sql<string>`count(*) filter (where "status" = ${MessageReportStatus.Resolved})`;
	const notUpheld = sql<string>`count(*) filter (where "status" = ${MessageReportStatus.Disregarded})`;
	const [days, median, automatic, reporters, reported] = await Promise.all([
		reports()
			.select([
				sql<string>`to_char("reported_at" at time zone 'UTC', 'YYYY-MM-DD')`.as("day"),
				sql<DayRow["outcome"]>`case "status"
					when ${MessageReportStatus.Resolved} then 'upheld'
					when ${MessageReportStatus.Disregarded} then 'notUpheld'
					when ${MessageReportStatus.Pending} then 'waiting'
					else 'byItself'
				end`.as("outcome"),
				sql<string>`count(*)`.as("count")
			])
			.groupBy(["day", "outcome"])
			.execute(),
		reports()
			.select(medianMs("reported_at").as("median"))
			.where("status", "in", [
				MessageReportStatus.Resolved,
				MessageReportStatus.Disregarded
			])
			.executeTakeFirst(),
		reports()
			.select(["auto_reason", sql<string>`count(*)`.as("count")])
			.where("status", "in", [
				MessageReportStatus.AutoResolved,
				MessageReportStatus.AutoDisregarded
			])
			.groupBy("auto_reason")
			.execute(),
		database
			.selectFrom(
				reports()
					.select([
						// Everyone who joined a report made it too.
						sql<string>`unnest(array_prepend("reported_by", "additional_reporters"))`.as(
							"user_id"
						),
						"status"
					])
					.as("made")
			)
			.select([
				"user_id",
				sql<string>`count(*)`.as("reports"),
				upheld.as("upheld"),
				notUpheld.as("not_upheld")
			])
			.groupBy("user_id")
			.orderBy(sql`count(*)`, "desc")
			.orderBy("user_id")
			.limit(RANKED_PEOPLE)
			.execute(),
		reports()
			.select(["author_id", sql<string>`count(*)`.as("reports"), upheld.as("upheld")])
			.groupBy("author_id")
			.orderBy(sql`count(*)`, "desc")
			.orderBy("author_id")
			.limit(RANKED_PEOPLE)
			.execute()
	]);

	return {
		...countOutcomes(period, days, median?.median ?? null),
		automatic: automatic
			.map(row => ({
				// Reports closed before the reason was kept have none.
				reason: row.auto_reason ? AUTOMATIC_REASONS[row.auto_reason] : "Not recorded",
				count: Number(row.count)
			}))
			.sort((first, second) => second.count - first.count),
		reporters: reporters.map(row => ({
			userId: row.user_id,
			reports: Number(row.reports),
			upheld: Number(row.upheld),
			notUpheld: Number(row.not_upheld)
		})),
		reported: reported.map(row => ({
			userId: row.author_id,
			reports: Number(row.reports),
			upheld: Number(row.upheld)
		}))
	};
}

/**
 * Reads how the ban requests made in a period stand.
 *
 * @param database The database.
 * @param guildId The server.
 * @param period The period.
 * @returns The figures.
 */
export async function readBanRequestFigures(
	database: Kysely<DB>,
	guildId: string,
	period: Period
): Promise<DashboardOutcomeStatistics> {
	const requests = () =>
		database
			.selectFrom("BanRequest")
			.where("guild_id", "=", guildId)
			.where("requested_at", ">=", period.since);
	const [days, median] = await Promise.all([
		requests()
			.select([
				sql<string>`to_char("requested_at" at time zone 'UTC', 'YYYY-MM-DD')`.as("day"),
				sql<DayRow["outcome"]>`case "status"
					when ${BanRequestStatus.Accepted} then 'upheld'
					when ${BanRequestStatus.Denied} then 'notUpheld'
					when ${BanRequestStatus.Pending} then 'waiting'
					else 'byItself'
				end`.as("outcome"),
				sql<string>`count(*)`.as("count")
			])
			.groupBy(["day", "outcome"])
			.execute(),
		requests()
			.select(medianMs("requested_at").as("median"))
			.where("status", "in", [BanRequestStatus.Accepted, BanRequestStatus.Denied])
			.executeTakeFirst()
	]);

	return countOutcomes(period, days, median?.median ?? null);
}

/**
 * Reads what each moderator decided on the reports and ban requests made in a period.
 *
 * @param database The database.
 * @param guildId The server.
 * @param period The period.
 * @returns The moderators, by ID.
 */
export async function readModeratorFigures(
	database: Kysely<DB>,
	guildId: string,
	period: Period
): Promise<ModeratorFigures[]> {
	const [reports, requests] = await Promise.all([
		database
			.selectFrom("MessageReport")
			.select(["resolved_by", "status", sql<string>`count(*)`.as("count")])
			.where("guild_id", "=", guildId)
			.where("reported_at", ">=", period.since)
			.where("status", "in", [
				MessageReportStatus.Resolved,
				MessageReportStatus.Disregarded
			])
			.where("resolved_by", "is not", null)
			.groupBy(["resolved_by", "status"])
			.execute(),
		database
			.selectFrom("BanRequest")
			.select(["resolved_by", "status", sql<string>`count(*)`.as("count")])
			.where("guild_id", "=", guildId)
			.where("requested_at", ">=", period.since)
			.where("status", "in", [BanRequestStatus.Accepted, BanRequestStatus.Denied])
			.where("resolved_by", "is not", null)
			.groupBy(["resolved_by", "status"])
			.execute()
	]);
	const moderators = new Map<string, ModeratorFigures>();
	const moderator = (userId: string): ModeratorFigures => {
		const known = moderators.get(userId);

		if (known) return known;

		const added = {
			userId,
			reportsUpheld: 0,
			reportsNotUpheld: 0,
			banRequestsAccepted: 0,
			banRequestsDenied: 0
		};

		moderators.set(userId, added);

		return added;
	};

	for (const row of reports) {
		if (!row.resolved_by) continue;

		const figures = moderator(row.resolved_by);

		if (row.status === MessageReportStatus.Resolved)
			figures.reportsUpheld += Number(row.count);
		else figures.reportsNotUpheld += Number(row.count);
	}

	for (const row of requests) {
		if (!row.resolved_by) continue;

		const figures = moderator(row.resolved_by);

		if (row.status === BanRequestStatus.Accepted)
			figures.banRequestsAccepted += Number(row.count);
		else figures.banRequestsDenied += Number(row.count);
	}

	return [...moderators.values()]
		.sort((first, second) => first.userId.localeCompare(second.userId))
		.slice(0, MAX_MODERATORS);
}

/**
 * Totals outcomes over a period, with every day present.
 *
 * @param period The period.
 * @param rows Counts by day and outcome.
 * @param medianReviewMs The median time to a decision.
 * @returns The figures.
 */
function countOutcomes(
	period: Period,
	rows: readonly DayRow[],
	medianReviewMs: number | null
): DashboardOutcomeStatistics {
	const days = new Map(
		period.days.map(day => [day, { day, upheld: 0, notUpheld: 0, byItself: 0, waiting: 0 }])
	);
	const total = { upheld: 0, notUpheld: 0, byItself: 0, waiting: 0 };

	for (const row of rows) {
		const day = days.get(row.day);

		if (!day) continue;

		day[row.outcome] += Number(row.count);
		total[row.outcome] += Number(row.count);
	}

	return {
		...total,
		total: total.upheld + total.notUpheld + total.byItself + total.waiting,
		medianReviewMs,
		days: [...days.values()]
	};
}

/**
 * The median time from when something was made to its decision, in milliseconds.
 *
 * @param made The column it was made at.
 * @returns The expression.
 */
function medianMs(made: string): RawBuilder<number | null> {
	return sql<number | null>`percentile_cont(0.5) within group (
		order by extract(epoch from "resolved_at" - ${sql.ref(made)})
	) * 1000`;
}

/**
 * Reads the Statistics page: each flow's cases from the daily totals, and how the reports and ban
 * requests made in the period stand. What each moderator decided is shown only to those with
 * settings access.
 *
 * @param context The authorized guild and viewer.
 * @param request The period.
 * @returns The figures.
 */
export async function getStatistics(
	context: DashboardContext,
	{ days }: RequestOutput<typeof rpcRequestStatistics>
): Promise<ResponseInput<typeof rpcRequestStatistics>> {
	const { guild, config, access } = context;
	const period = periodOf(new Date(), days);
	const [flows, kinds, reports, banRequests, moderators, lookups] = await Promise.all([
		readFlowFigures(database, guild.id, period),
		readKindFigures(database, guild.id, period),
		readReportFigures(database, guild.id, period),
		readBanRequestFigures(database, guild.id, period),
		access.allowed ? readModeratorFigures(database, guild.id, period) : null,
		createLookups(context)
	]);
	const named = <Entry extends { readonly userId: string }>(
		entries: readonly Entry[]
	): Promise<(Omit<Entry, "userId"> & { person: DashboardPerson })[]> =>
		Promise.all(
			entries.map(async ({ userId, ...figures }) => ({
				...figures,
				person: await lookups.person(userId)
			}))
		);
	const current = new Map(config.data.detection.flows.map(flow => [flow.id, flow.name]));
	const decided = moderators ? await named(moderators) : null;

	return {
		days,
		keptDays: config.data.detection.statistics_days,
		flows: flows.map(flow => ({
			...flow,
			name: current.get(flow.flowId) ?? flow.name,
			isRemoved: !current.has(flow.flowId)
		})),
		kinds: await Promise.all(
			kinds.map(async entry => ({
				...entry,
				label: await DetectionManager.kindName(config, entry.kind)
			}))
		),
		reports: {
			...reports,
			reporters: await named(reports.reporters),
			reported: await named(reports.reported)
		},
		banRequests,
		// By name, since this is no ranking.
		moderators:
			decided?.sort((first, second) =>
				(first.person.username ?? first.person.id).localeCompare(
					second.person.username ?? second.person.id
				)
			) ?? null
	};
}
