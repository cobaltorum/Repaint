import {
	BanRequest,
	DB,
	MessageDeletionSource,
	MessageReport,
	BanRequestStatus,
	DetectionCase,
	MessageReportStatus,
	DetectionSubjectType
} from "@repaint/database";
import {
	DashboardBanRequestDetail,
	DashboardBanRequestSummary,
	DashboardPerson,
	DashboardReportDetail,
	DashboardReportSummary,
	DashboardReportedMessage,
	DashboardCaseQuery,
	DashboardQueueKind,
	DashboardSourceMark,
	DashboardReportContent,
	DashboardReportedText,
	rpcRequestBanRequest,
	rpcRequestDeleteReportedMessage,
	rpcRequestPunishReportedMember,
	rpcRequestReport,
	rpcRequestReportContent,
	rpcRequestReviewBanRequest,
	rpcRequestReviewReport
} from "@repaint/dashboard-contracts";
import { Kysely, SelectExpression, sql, RawBuilder } from "kysely";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { ResponseRenderResult } from "@repaint/responses";
import {
	CaseLookups,
	CASE_PAGE_SIZE,
	listCases,
	matchingCases,
	readSourceMarks
} from "@lib/detection/CaseBrowser.js";
import { readAgeConfirmation, plainResponse, DashboardContext } from "@lib/Dashboard.js";
import { canReadChannel } from "@lib/Permissions.js";
import { database } from "@root/Runtime.js";
import { fetchViewer, createLookups, describePunishments } from "./detection/managers/Dashboard.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";
import { BanRequestManager } from "@lib/BanRequests.js";

/**
 * The most reporters one report's view names.
 */
const MAX_LISTED_REPORTERS = 10;

/**
 * The columns of a report that hold nothing anyone wrote. Attachments are only counted, in the
 * database, so their links never leave it.
 */
export const REPORT_ROW_COLUMNS = [
	"id",
	"guild_id",
	"status",
	"author_id",
	"channel_id",
	"message_id",
	"message_url",
	"message_created_at",
	"message_edited_at",
	"message_deleted",
	"message_deleted_by",
	"message_deleted_source",
	"reference_id",
	"reference_channel_id",
	"reference_author_id",
	"reference_url",
	"reference_created_at",
	"reference_deleted",
	"reference_deleted_by",
	"reference_deleted_source",
	"reported_by",
	"additional_reporters",
	"reported_at",
	"auto_disregard_at",
	"review_channel_id",
	"review_message_id",
	"resolved_by",
	"resolved_at",
	sql<number>`cardinality("attachment_urls")`.as("attachments"),
	sql<number>`cardinality("reference_attachment_urls")`.as("reference_attachments")
] satisfies readonly SelectExpression<DB, "MessageReport">[];

/**
 * A report as the dashboard reads one.
 */
export type ReportRow = Pick<
	MessageReport,
	Extract<(typeof REPORT_ROW_COLUMNS)[number], string>
> & {
	readonly attachments: number;
	readonly reference_attachments: number;
};

/**
 * A ban request as the dashboard reads one.
 */
export type BanRequestRow = BanRequest;

/**
 * How a message's deletion is worded, by what deleted it.
 */
const DELETION_TEXT: Record<MessageDeletionSource, string> = {
	[MessageDeletionSource.Repaint]: "Deleted by Repaint",
	[MessageDeletionSource.Reviewer]: "Deleted by a moderator",
	[MessageDeletionSource.Moderator]: "Deleted by a moderator",
	[MessageDeletionSource.Bot]: "Deleted by a bot",
	[MessageDeletionSource.Ban]: "Deleted by a ban",
	[MessageDeletionSource.Author]: "Deleted by its author or a bot",
	[MessageDeletionSource.Unknown]: "Deleted"
};

/**
 * One of a report's messages, as the report stores it.
 */
interface StoredMessage {
	readonly which: DashboardReportedMessage["which"];
	readonly url: string;
	readonly channelId: string;
	readonly authorId: string | null;
	readonly postedAt: Date | null;
	readonly deletion: {
		readonly source: MessageDeletionSource | null;
		readonly by: string | null;
	} | null;
	readonly attachments: number;
	readonly editedAt: Date | null;
}

/**
 * Reads one of a server's reports, or null when the server has no such report.
 *
 * @param database The database.
 * @param guildId The server.
 * @param reportId The report.
 * @returns The report, without anything anyone wrote.
 */
export async function readReportRow(
	database: Kysely<DB>,
	guildId: string,
	reportId: string
): Promise<ReportRow | null> {
	const found = await database
		.selectFrom("MessageReport")
		.select(REPORT_ROW_COLUMNS)
		.where("guild_id", "=", guildId)
		.where("id", "=", reportId)
		.executeTakeFirst();

	return found ?? null;
}

/**
 * Reads one of a server's ban requests, or null when the server has no such request.
 *
 * @param database The database.
 * @param guildId The server.
 * @param requestId The request.
 * @returns The request.
 */
export async function readBanRequestRow(
	database: Kysely<DB>,
	guildId: string,
	requestId: string
): Promise<BanRequestRow | null> {
	const found = await database
		.selectFrom("BanRequest")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("id", "=", requestId)
		.executeTakeFirst();

	return found ?? null;
}

/**
 * Describes one report in a list.
 *
 * @param lookups Names what the row mentions.
 * @param row The report.
 * @returns The row.
 */
export async function describeReportSummary(
	lookups: CaseLookups,
	row: ReportRow
): Promise<DashboardReportSummary> {
	return {
		kind: "report",
		id: row.id,
		member: await lookups.person(row.author_id),
		channel: await lookups.channel(row.channel_id),
		reporters: 1 + row.additional_reporters.length,
		isMessageDeleted: row.message_deleted,
		openedAt: row.reported_at.getTime()
	};
}

/**
 * Describes one ban request in a list.
 *
 * @param lookups Names who it's about and who asked.
 * @param row The request.
 * @returns The row.
 */
export async function describeBanRequestSummary(
	lookups: CaseLookups,
	row: BanRequestRow
): Promise<DashboardBanRequestSummary> {
	const [member, requestedBy] = await Promise.all([
		lookups.person(row.target_id),
		lookups.person(row.requested_by)
	]);

	return {
		kind: "ban_request",
		id: row.id,
		member,
		requestedBy,
		openedAt: row.requested_at.getTime()
	};
}

/**
 * Describes everything the report view shows, apart from what its messages and reporter say and
 * what the viewer may do with it.
 *
 * @param lookups Names what the report mentions.
 * @param row The report.
 * @returns The report.
 */
export async function describeReport(
	lookups: CaseLookups,
	row: ReportRow
): Promise<Omit<DashboardReportDetail, "canReview" | "punishments">> {
	const reporters = [row.reported_by, ...row.additional_reporters];
	const listed = reporters.slice(0, MAX_LISTED_REPORTERS);
	const stored: StoredMessage[] = [
		{
			which: "original",
			url: row.message_url,
			channelId: row.channel_id,
			authorId: row.author_id,
			postedAt: row.message_created_at,
			deletion: row.message_deleted
				? { source: row.message_deleted_source, by: row.message_deleted_by }
				: null,
			attachments: row.attachments,
			editedAt: row.message_edited_at
		}
	];

	if (row.reference_url && row.reference_channel_id)
		stored.push({
			which: "reference",
			url: row.reference_url,
			channelId: row.reference_channel_id,
			authorId: row.reference_author_id,
			postedAt: row.reference_created_at,
			deletion: row.reference_deleted
				? { source: row.reference_deleted_source, by: row.reference_deleted_by }
				: null,
			attachments: row.reference_attachments,
			editedAt: null
		});

	return {
		id: row.id,
		status: row.status,
		messages: await Promise.all(stored.map(message => describeMessage(lookups, message))),
		reporters: await Promise.all(listed.map(id => lookups.person(id))),
		omittedReporters: reporters.length - listed.length,
		reportedAt: row.reported_at.getTime(),
		autoDisregardAt:
			row.status === "Pending" ? (row.auto_disregard_at?.getTime() ?? null) : null,
		closed: row.resolved_at
			? { by: await personOrNone(lookups, row.resolved_by), at: row.resolved_at.getTime() }
			: null,
		reviewUrl:
			row.review_channel_id && row.review_message_id
				? messageURL(row.guild_id, row.review_channel_id, row.review_message_id)
				: null
	};
}

/**
 * Describes everything the ban request view shows, apart from what the viewer may do with it.
 *
 * @param lookups Names who it's about and who asked or closed it.
 * @param row The request.
 * @param reviewChannelId The channel review messages go to now, since a request doesn't record
 * where its own went.
 * @returns The request.
 */
export async function describeBanRequest(
	lookups: CaseLookups,
	row: BanRequestRow,
	reviewChannelId: string | null
): Promise<Omit<DashboardBanRequestDetail, "canReview">> {
	const [member, requestedBy] = await Promise.all([
		lookups.person(row.target_id),
		lookups.person(row.requested_by)
	]);

	return {
		id: row.id,
		status: row.status,
		member,
		requestedBy,
		reason: row.reason,
		requestedAt: row.requested_at.getTime(),
		banEndsAt: row.expires_at?.getTime() ?? null,
		isTimedOut: row.status === "Pending" && row.target_timed_out,
		closed: row.resolved_at
			? {
					by: await personOrNone(lookups, row.resolved_by),
					at: row.resolved_at.getTime(),
					reason: row.review_reason
				}
			: null,
		reviewUrl:
			reviewChannelId && row.review_message_id
				? messageURL(row.guild_id, reviewChannelId, row.review_message_id)
				: null
	};
}

/**
 * Describes one of a report's messages, without anything it says.
 *
 * @param lookups Names its channel, author, and deleter.
 * @param message The message, as the report stores it.
 * @returns The message.
 */
async function describeMessage(
	lookups: CaseLookups,
	message: StoredMessage
): Promise<DashboardReportedMessage> {
	const { deletion } = message;

	return {
		which: message.which,
		url: message.url,
		channel: await lookups.channel(message.channelId),
		author: await personOrNone(lookups, message.authorId),
		postedAt: message.postedAt?.getTime() ?? null,
		deletion: deletion
			? {
					text: DELETION_TEXT[deletion.source ?? MessageDeletionSource.Unknown],
					by: await personOrNone(lookups, deletion.by)
				}
			: null,
		attachments: message.attachments,
		editedAt: message.editedAt?.getTime() ?? null
	};
}

/**
 * Names a person, if there's one to name.
 *
 * @param lookups Names people.
 * @param userId The person, or null.
 * @returns Their names, or null.
 */
async function personOrNone(
	lookups: CaseLookups,
	userId: string | null
): Promise<DashboardPerson | null> {
	return userId ? lookups.person(userId) : null;
}

/**
 * Links a Discord message.
 *
 * @param guildId The server.
 * @param channelId The channel.
 * @param messageId The message.
 * @returns The link.
 */
function messageURL(guildId: string, channelId: string, messageId: string): string {
	return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

/**
 * One row of a list, as it's stored.
 */
export type QueueEntry =
	| {
			readonly kind: "case";
			readonly row: DetectionCase & { readonly sources: DashboardSourceMark[] };
	  }
	| { readonly kind: "report"; readonly row: ReportRow }
	| { readonly kind: "ban_request"; readonly row: BanRequestRow };

/**
 * One page of the Queue or of Cases.
 */
export interface QueuePage {
	/** The rows, in order. */
	readonly entries: readonly QueueEntry[];

	/** How many match, over every page. */
	readonly total: number;

	/** The page, which is the last one when the one asked for is past it. */
	readonly page: number;
}

/**
 * What each kind's part of the Queue selects, so the parts can be put in one order.
 */
interface WaitingRow {
	/** What it is. */
	readonly kind: DashboardQueueKind;

	/** Its ID. */
	readonly id: string;

	/** Its score, which only cases have. */
	readonly score: number | null;

	/** When it opened. */
	readonly opened_at: Date;

	/** Whether a flow's step escalated it, which lists it first in the Queue. */
	readonly escalated: boolean;
}

/**
 * Lists a page of what a server's moderators are asked for: the Queue, with open cases, pending
 * member reports, and pending ban requests together, or every case. Reports and ban requests keep
 * their own records, so they're listed whether AI Auto Moderation is on or off, and nothing they
 * say is read here.
 *
 * @param database The database.
 * @param guildId The server.
 * @param query Which of it, in what order, and which page.
 * @returns The page.
 */
export async function listQueue(
	database: Kysely<DB>,
	guildId: string,
	query: DashboardCaseQuery
): Promise<QueuePage> {
	if (query.view === "history") {
		const found = await listCases(database, guildId, query);

		return {
			entries: found.rows.map(row => ({ kind: "case", row })),
			total: found.total,
			page: found.page
		};
	}

	const parts = waitingParts(database, guildId, query);

	if (!parts.length) return { entries: [], total: 0, page: 1 };

	const waiting = sql<WaitingRow>`(${sql.join(parts, sql` union all `)})`.as("waiting");
	const counted = await database
		.selectFrom(waiting)
		.select(eb => eb.fn.countAll<string>().as("count"))
		.executeTakeFirstOrThrow();
	const total = Number(counted.count);
	const page = Math.min(query.page, Math.max(1, Math.ceil(total / CASE_PAGE_SIZE)));
	const direction = query.sort === "newest" ? "desc" : "asc";
	const rows = await database
		.selectFrom(waiting)
		.selectAll()
		// Escalated cases come first in the Queue whatever its order.
		.$if(query.view === "queue", builder => builder.orderBy("escalated", "desc"))
		// What has no score comes after what has one.
		.$if(query.sort === "score", builder =>
			builder.orderBy("score", order => order.desc().nullsLast())
		)
		.orderBy("opened_at", direction)
		.orderBy("kind", direction)
		.orderBy("id", direction)
		.limit(CASE_PAGE_SIZE)
		.offset((page - 1) * CASE_PAGE_SIZE)
		.execute();

	return { entries: await readEntries(database, guildId, rows), total, page };
}

/**
 * Counts the reports and ban requests waiting, which each have a limit of their own.
 *
 * @param database The database.
 * @param guildId The server.
 * @returns How many of each wait.
 */
export async function countWaitingRecords(
	database: Kysely<DB>,
	guildId: string
): Promise<{ reports: number; banRequests: number }> {
	const [reports, banRequests] = await Promise.all([
		database
			.selectFrom("MessageReport")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("status", "=", MessageReportStatus.Pending)
			.executeTakeFirstOrThrow(),
		database
			.selectFrom("BanRequest")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.where("status", "=", BanRequestStatus.Pending)
			.executeTakeFirstOrThrow()
	]);

	return { reports: Number(reports.count), banRequests: Number(banRequests.count) };
}

/**
 * Builds each kind's part of the Queue, leaving out a kind no filter could match: only cases come
 * from a flow, only cases and reports have a source, and a report's is always members.
 *
 * @param database The database.
 * @param guildId The server.
 * @param query The Queue's filters.
 * @returns The parts, each selecting the same columns.
 */
function waitingParts(
	database: Kysely<DB>,
	guildId: string,
	query: DashboardCaseQuery
): RawBuilder<unknown>[] {
	const { show, flowId, source, memberId, openedFrom, openedBefore } = query;
	const wants = (kind: DashboardQueueKind): boolean => !show || show === kind;
	const parts: RawBuilder<unknown>[] = [];

	if (wants("case")) {
		const cases = matchingCases(database, guildId, query).select([
			sql<string>`'case'`.as("kind"),
			"case.id as id",
			sql<number | null>`"case"."score"`.as("score"),
			"case.opened_at as opened_at",
			sql<boolean>`"case"."escalated_at" is not null`.as("escalated")
		]);

		parts.push(sql`${cases}`);
	}

	if (wants("report") && !flowId && (!source || source === "Report")) {
		let reports = database
			.selectFrom("MessageReport")
			.where("guild_id", "=", guildId)
			.where("status", "=", MessageReportStatus.Pending);

		if (memberId) reports = reports.where("author_id", "=", memberId);
		if (openedFrom !== undefined)
			reports = reports.where("reported_at", ">=", new Date(openedFrom));
		if (openedBefore !== undefined)
			reports = reports.where("reported_at", "<", new Date(openedBefore));

		const selected = reports.select([
			sql<string>`'report'`.as("kind"),
			"id",
			sql<number | null>`null::integer`.as("score"),
			"reported_at as opened_at",
			sql<boolean>`false`.as("escalated")
		]);

		parts.push(sql`${selected}`);
	}

	if (wants("ban_request") && !flowId && !source) {
		let requests = database
			.selectFrom("BanRequest")
			.where("guild_id", "=", guildId)
			.where("status", "=", BanRequestStatus.Pending);

		if (memberId) requests = requests.where("target_id", "=", memberId);
		if (openedFrom !== undefined)
			requests = requests.where("requested_at", ">=", new Date(openedFrom));
		if (openedBefore !== undefined)
			requests = requests.where("requested_at", "<", new Date(openedBefore));

		const selected = requests.select([
			sql<string>`'ban_request'`.as("kind"),
			"id",
			sql<number | null>`null::integer`.as("score"),
			"requested_at as opened_at",
			sql<boolean>`false`.as("escalated")
		]);

		parts.push(sql`${selected}`);
	}

	return parts;
}

/**
 * Reads the rows a page listed, keeping its order. One can go between being listed and being read.
 *
 * @param database The database.
 * @param guildId The server.
 * @param listed The page's rows.
 * @returns Each row's record.
 */
async function readEntries(
	database: Kysely<DB>,
	guildId: string,
	listed: readonly Pick<WaitingRow, "kind" | "id">[]
): Promise<QueueEntry[]> {
	const idsOf = (kind: DashboardQueueKind): string[] =>
		listed.filter(row => row.kind === kind).map(row => row.id);
	const caseIds = idsOf("case");
	const reportIds = idsOf("report");
	const requestIds = idsOf("ban_request");
	const [cases, marks, reports, requests] = await Promise.all([
		caseIds.length
			? database
					.selectFrom("DetectionCase")
					.selectAll()
					.where("guild_id", "=", guildId)
					.where("id", "in", caseIds)
					.execute()
			: [],
		readSourceMarks(database, guildId, caseIds),
		reportIds.length
			? database
					.selectFrom("MessageReport")
					.select(REPORT_ROW_COLUMNS)
					.where("guild_id", "=", guildId)
					.where("id", "in", reportIds)
					.execute()
			: [],
		requestIds.length
			? database
					.selectFrom("BanRequest")
					.selectAll()
					.where("guild_id", "=", guildId)
					.where("id", "in", requestIds)
					.execute()
			: []
	]);
	const found = new Map<string, QueueEntry>();

	for (const row of cases)
		found.set(`case ${row.id}`, {
			kind: "case",
			row: { ...row, sources: marks.get(row.id) ?? [] }
		});
	for (const row of reports) found.set(`report ${row.id}`, { kind: "report", row });
	for (const row of requests) found.set(`ban_request ${row.id}`, { kind: "ban_request", row });

	return listed.flatMap(row => found.get(`${row.kind} ${row.id}`) ?? []);
}

/**
 * One of a report's messages, with what it said.
 */
interface StoredText {
	readonly which: DashboardReportedText["which"];
	readonly messageId: string;
	readonly channelId: string;
	readonly text: string | null;
	readonly editedText: string | null;
}

/**
 * Answers a viewer who asks for a waiting report's text. Their age confirmation is read first, on
 * every call, so nothing a report holds is read for someone without one. A message's text is sent
 * only where they can read its channel, and never where AI Auto Moderation withheld it, in any case
 * in the server. The reporter's reason goes with the reported message's text, since it can quote it.
 * The caller has already checked that they may open the server's moderation dashboard.
 *
 * @param database The database.
 * @param data The server, the report, the viewer, and what they can read.
 * @returns The text they may see, or why there's none.
 */
export async function answerReportContent(
	database: Kysely<DB>,
	data: {
		readonly guildId: string;
		readonly reportId: string;
		readonly viewerId: string;
		canRead(channelId: string): Promise<boolean>;
	}
): Promise<DashboardReportContent> {
	if (!(await readAgeConfirmation(database, data.viewerId))) return { status: "unconfirmed" };

	const report = await database
		.selectFrom("MessageReport")
		.select([
			"status",
			"message_id",
			"channel_id",
			"message_content",
			"message_edited_content",
			"reference_id",
			"reference_channel_id",
			"reference_content",
			"report_reason"
		])
		.where("guild_id", "=", data.guildId)
		.where("id", "=", data.reportId)
		.executeTakeFirst();

	if (!report) return { status: "not_found" };

	// A closed report keeps its record, and its text stays in Discord's review message.
	if (report.status !== MessageReportStatus.Pending) return { status: "closed" };

	const stored: StoredText[] = [
		{
			which: "original",
			messageId: report.message_id,
			channelId: report.channel_id,
			text: report.message_content,
			editedText: report.message_edited_content
		}
	];

	if (report.reference_id && report.reference_channel_id)
		stored.push({
			which: "reference",
			messageId: report.reference_id,
			channelId: report.reference_channel_id,
			text: report.reference_content,
			editedText: null
		});

	const withheld = await readWithheldMessages(
		database,
		data.guildId,
		stored.map(message => message.messageId)
	);
	const messages = await Promise.all(
		stored.map(async (message): Promise<DashboardReportedText> => {
			const hidden = withheld.has(message.messageId)
				? "withheld"
				: (await data.canRead(message.channelId))
					? null
					: "no_access";

			return {
				which: message.which,
				text: hidden ? null : message.text,
				editedText: hidden ? null : message.editedText,
				hidden
			};
		})
	);
	const isOriginalShown = messages[0]?.hidden === null;

	return {
		status: "shown",
		messages,
		reason: isOriginalShown ? report.report_reason : null
	};
}

/**
 * Finds which messages AI Auto Moderation withheld the text of, in any case in the server.
 *
 * @param database The database.
 * @param guildId The server.
 * @param messageIds The messages.
 * @returns The messages whose text is withheld.
 */
async function readWithheldMessages(
	database: Kysely<DB>,
	guildId: string,
	messageIds: readonly string[]
): Promise<ReadonlySet<string>> {
	const rows = await database
		.selectFrom("DetectionSignal")
		.select(["subject_id", "evidence"])
		.where("guild_id", "=", guildId)
		.where("subject_type", "=", DetectionSubjectType.Message)
		.where("subject_id", "in", [...messageIds])
		.execute();

	return new Set(
		rows
			.filter(
				row =>
					typeof row.evidence === "object" &&
					row.evidence !== null &&
					"withheld" in row.evidence
			)
			.map(row => row.subject_id)
	);
}

/**
 * Reads one of the server's member reports for the moderation dashboard, without anything its
 * messages or its reporter say, and what the viewer may do with it.
 *
 * @param context The authorized guild and viewer.
 * @param request The report.
 * @returns The report, or null when the server has no such report.
 */
export async function getReport(
	context: DashboardContext,
	{ reportId }: RequestOutput<typeof rpcRequestReport>
): Promise<ResponseInput<typeof rpcRequestReport>> {
	const { guild, actor, config } = context;
	const row = await readReportRow(database, guild.id, reportId);

	if (!row) return null;

	const viewer = await fetchViewer(guild.id, actor);
	const canReview =
		row.status === MessageReportStatus.Pending &&
		MessageReportManager.canReview(viewer, config);

	return {
		...(await describeReport(await createLookups(context), row)),
		canReview,
		punishments: canReview
			? await describePunishments(guild.id, viewer, row.author_id, config)
			: []
	};
}

/**
 * Reads one of the server's ban requests for the moderation dashboard, and whether the viewer may
 * review it.
 *
 * @param context The authorized guild and viewer.
 * @param request The request.
 * @returns The request, or null when the server has no such request.
 */
export async function getBanRequest(
	context: DashboardContext,
	{ requestId }: RequestOutput<typeof rpcRequestBanRequest>
): Promise<ResponseInput<typeof rpcRequestBanRequest>> {
	const { guild, actor, config } = context;
	const row = await readBanRequestRow(database, guild.id, requestId);

	if (!row) return null;

	const viewer = await fetchViewer(guild.id, actor);
	const reviewChannelId = config.data.ban_requests.webhook?.channel_id ?? null;

	return {
		...(await describeBanRequest(await createLookups(context), row, reviewChannelId)),
		canReview: row.status === "Pending" && BanRequestManager.canReview(viewer, config)
	};
}

/**
 * Sends a viewer a waiting report's text, where they may see it.
 *
 * @param context The authorized guild and viewer.
 * @param request The report.
 * @returns The text, or why there's none.
 */
export async function getReportContent(
	{ guild, actor }: DashboardContext,
	{ reportId }: RequestOutput<typeof rpcRequestReportContent>
): Promise<ResponseInput<typeof rpcRequestReportContent>> {
	// Read once, and only once the age confirmation lets anything be read.
	let viewer: ReturnType<typeof fetchViewer> | null = null;

	return answerReportContent(database, {
		guildId: guild.id,
		reportId,
		viewerId: actor,
		canRead: async channelId => {
			viewer ??= fetchViewer(guild.id, actor);

			return canReadChannel(guild.id, channelId, await viewer);
		}
	});
}

/**
 * Resolves or disregards a report as the viewer, through its review message's own code.
 *
 * @param context The authorized guild and viewer.
 * @param request The report and the verdict.
 * @returns How it went, in plain words.
 */
export async function reviewReport(
	{ guild, actor, config }: DashboardContext,
	{ reportId, action }: RequestOutput<typeof rpcRequestReviewReport>
): Promise<ResponseInput<typeof rpcRequestReviewReport>> {
	const reviewer = await fetchViewer(guild.id, actor);

	return toReply(
		await MessageReportManager.reviewReport({ reportId, action, reviewer, config })
	);
}

/**
 * Deletes a reported message, or the one it replied to, as the viewer.
 *
 * @param context The authorized guild and viewer.
 * @param request The report and which message.
 * @returns How it went, in plain words.
 */
export async function deleteReportedMessage(
	{ guild, actor, config }: DashboardContext,
	{ reportId, which }: RequestOutput<typeof rpcRequestDeleteReportedMessage>
): Promise<ResponseInput<typeof rpcRequestDeleteReportedMessage>> {
	const reviewer = await fetchViewer(guild.id, actor);

	return toReply(
		await MessageReportManager.deleteReportedMessage({
			reportId,
			target: which,
			reviewer,
			config
		})
	);
}

/**
 * Punishes a report's author as the viewer. The report stays waiting, as from its message.
 *
 * @param context The authorized guild and viewer.
 * @param request The report, the punishment, and its reason and duration.
 * @returns How it went, in plain words.
 */
export async function punishReportedMember(
	{ guild, actor, config }: DashboardContext,
	{ reportId, action, reason, duration }: RequestOutput<typeof rpcRequestPunishReportedMember>
): Promise<ResponseInput<typeof rpcRequestPunishReportedMember>> {
	const reviewer = await fetchViewer(guild.id, actor);

	return toReply(
		await MessageReportManager.punishReportedMember({
			reportId,
			action,
			reviewer,
			reason: reason?.trim() || null,
			expiration: duration?.trim() || null,
			config,
			surface: "dashboard"
		})
	);
}

/**
 * Accepts, denies, or disregards a ban request as the viewer, through its review message's own
 * code.
 *
 * @param context The authorized guild and viewer.
 * @param request The request, the verdict, and the reviewer's reason.
 * @returns How it went, in plain words.
 */
export async function reviewBanRequest(
	{ guild, actor, config }: DashboardContext,
	{ requestId, action, reason }: RequestOutput<typeof rpcRequestReviewBanRequest>
): Promise<ResponseInput<typeof rpcRequestReviewBanRequest>> {
	const reviewer = await fetchViewer(guild.id, actor);

	return toReply(
		await BanRequestManager.reviewRequest({
			requestId,
			action,
			reviewer,
			config,
			reason: reason?.trim() || null
		})
	);
}

/**
 * Turns the server's own response into what the dashboard is told. A server's own responses can
 * quote what was reported, so only their plain words are passed on.
 *
 * @param response The rendered response.
 * @returns The dashboard's reply.
 */
function toReply(response: ResponseRenderResult): { done: boolean; message: string } {
	return {
		done: response.status === "ready" && response.type === "normal",
		message: plainResponse(response)
	};
}
