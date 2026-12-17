import { MessageDeletionSource, MessageReportStatus, MessageReport } from "@repaint/database";
import { Snowflake } from "@discordjs/core";
import {
	ResponseRenderResult,
	createReviewerMemberVariables,
	ResponseRenderVariables,
	createMessageReportVariables,
	createTargetUserVariables
} from "@repaint/responses";
import { Member, Message, User } from "@repaint/discord-core";
import { sql } from "kysely";
import { GuildConfig } from "@config/GuildConfig.js";
import { database, client } from "@root/Runtime.js";
import { captureError, parseDiscordWebhookURL } from "@lib/Utils.js";
import { editReviewMessage, prepareReviewPost } from "@lib/Reviews.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { sendLog } from "@lib/Logging.js";

/**
 * The maximum number of pending modal drafts retained by one process.
 */
export const MaximumDrafts = 5_000;

/**
 * How long a pending report modal may remain open.
 */
export const DraftLifetime = 15 * 60 * 1_000;

/**
 * How long a report-originated ban may wait for its gateway event.
 */
export const PreservedBanLifetime = 60 * 1_000;

/**
 * Number of reports displayed on one search page.
 */
export const ReportsPerPage = 5;

/**
 * Actions a moderator can take on a pending report.
 */
export const MessageReportReviewAction = {
	Resolve: "resolve",
	Disregard: "disregard"
} as const;

/**
 * A moderator action on a pending report.
 */
export type MessageReportReviewAction =
	(typeof MessageReportReviewAction)[keyof typeof MessageReportReviewAction];

/**
 * Supported message-report leaderboard queries.
 */
export const MessageReportLeaderboard = {
	Accuracy: "accuracy",
	Activity: "activity",
	Reported: "reported"
} as const;

/**
 * A message-report leaderboard query.
 */
export type MessageReportLeaderboard =
	(typeof MessageReportLeaderboard)[keyof typeof MessageReportLeaderboard];

export const ReviewStatuses = {
	[MessageReportReviewAction.Resolve]: MessageReportStatus.Resolved,
	[MessageReportReviewAction.Disregard]: MessageReportStatus.Disregarded
} as const;

/**
 * The deleted-message rule each way of deleting a reported message falls under. A deletion Repaint
 * can't explain has none.
 */
export const ReportDeletionRuleKeys = {
	[MessageDeletionSource.Repaint]: "repaint",
	[MessageDeletionSource.Reviewer]: "reviewer",
	[MessageDeletionSource.Moderator]: "moderator",
	[MessageDeletionSource.Bot]: "bot",
	[MessageDeletionSource.Ban]: "ban",
	[MessageDeletionSource.Author]: "author",
	[MessageDeletionSource.Unknown]: null
} as const;

/**
 * How a deleted-message rule closes a report, and how its review message then reads.
 */
export const ReportRuleOutcomes = {
	resolve: {
		status: MessageReportStatus.AutoResolved,
		label: "Auto-Resolved",
		responseKey: "message_report.reviewed_auto_resolved"
	},
	disregard: {
		status: MessageReportStatus.AutoDisregarded,
		label: "Auto-Disregarded",
		responseKey: "message_report.reviewed_auto_disregarded"
	}
} as const;

export const ReviewLabels = {
	[MessageReportReviewAction.Resolve]: "Resolved",
	[MessageReportReviewAction.Disregard]: "Disregarded"
} as const;

export const ReviewResponseKeys = {
	[MessageReportReviewAction.Resolve]: "message_report.resolved",
	[MessageReportReviewAction.Disregard]: "message_report.disregarded"
} as const;

export const ReviewMessageResponseKeys = {
	[MessageReportReviewAction.Resolve]: "message_report.reviewed_resolved",
	[MessageReportReviewAction.Disregard]: "message_report.reviewed_disregarded"
} as const;

/**
 * The kind of stored message selected by a report deletion control.
 */
export type MessageReportDeletionTarget = "original" | "reference";

/**
 * One short-lived message snapshot waiting for a reason modal submission.
 */
export interface MessageReportDraft {
	/**
	 * The message supplied by the context-menu interaction.
	 */
	readonly message: Message;
	/**
	 * The time after which the draft is no longer valid.
	 */
	readonly expiresAt: number;
}

/**
 * A pending report and its target, ready for a moderator action.
 */
export interface MessageReportActionContext {
	/**
	 * The pending report being acted upon.
	 */
	readonly report: MessageReport;

	/**
	 * The author of the reported message.
	 */
	readonly target: User;
}

/**
 * Input used to validate an interactive report action.
 */
export interface MessageReportActionContextData {
	/**
	 * The report selected by the moderator.
	 */
	readonly reportId: number;

	/**
	 * The member attempting to act on the report.
	 */
	readonly reviewer: Member;

	/**
	 * The guild configuration controlling report access.
	 */
	readonly config: GuildConfig;
}

/**
 * A report action that passed validation.
 */
export interface MessageReportActionContextSuccess {
	/**
	 * Whether validation succeeded.
	 */
	readonly ok: true;

	/**
	 * The pending report and its target.
	 */
	readonly context: MessageReportActionContext;
}

/**
 * A report action rejected during validation.
 */
export interface MessageReportActionContextFailure {
	/**
	 * Whether validation succeeded.
	 */
	readonly ok: false;

	/**
	 * The response explaining why the action was rejected.
	 */
	readonly response: ResponseRenderResult;
}

/**
 * The result of validating access to a report action.
 */
export type MessageReportActionContextResult =
	MessageReportActionContextSuccess | MessageReportActionContextFailure;

/**
 * One report preserved from the next matching automatic ban resolution.
 */
export interface PreservedBanReport {
	/**
	 * The report that should remain pending.
	 */
	readonly reportId: number;

	/**
	 * The time after which the gateway event is no longer expected.
	 */
	readonly expiresAt: number;
}

/**
 * One normalized report leaderboard row.
 */
export interface LeaderboardEntry {
	/**
	 * The Discord user ID represented by the row.
	 */
	readonly id: Snowflake;
	/**
	 * The number of reports represented by the row.
	 */
	readonly count: number;
	/**
	 * The accuracy percentage or raw count used to rank the row.
	 */
	readonly score: number;
}

/**
 * A punishment a reviewer can give a report's author.
 */
export type ReportPunishment = "Warn" | "Mute" | "Kick" | "Ban";

export class ReportState {
	/**
	 * Reports preserved from one expected guild-ban gateway event.
	 */
	private static readonly _preservedBanReports = new Map<string, PreservedBanReport>();

	/**
	 * Pending report modal drafts keyed by guild, reporter, and message.
	 */
	private static readonly _drafts = new Map<string, MessageReportDraft>();

	/**
	 * Preserves one report from the next matching automatic ban resolution.
	 *
	 * @param guildId The guild in which the report punishment is being issued.
	 * @param targetId The user who is about to be banned.
	 * @param reportId The report that should remain pending for its moderator.
	 * @returns A function that releases the reservation when the ban fails.
	 */
	public static preserveReportForNextBan(
		guildId: Snowflake,
		targetId: Snowflake,
		reportId: number
	): () => void {
		const key = this._banKey(guildId, targetId);
		const reservation = {
			reportId,
			expiresAt: Date.now() + PreservedBanLifetime
		};

		this._preservedBanReports.set(key, reservation);

		setTimeout(() => {
			if (this._preservedBanReports.get(key) === reservation)
				this._preservedBanReports.delete(key);
		}, PreservedBanLifetime).unref();

		return () => {
			if (this._preservedBanReports.get(key) === reservation)
				this._preservedBanReports.delete(key);
		};
	}

	/**
	 * Builds the key for one expected guild-ban gateway event.
	 *
	 * @param guildId The guild in which the ban occurs.
	 * @param targetId The user being banned.
	 * @returns The stable reservation key.
	 */
	private static _banKey(guildId: Snowflake, targetId: Snowflake): string {
		return `${guildId}:${targetId}`;
	}

	/**
	 * Takes the report preserved from one matching guild-ban event.
	 *
	 * @param guildId The guild in which the ban occurred.
	 * @param targetId The user who was banned.
	 * @returns The preserved report ID, or null when no live reservation exists.
	 */
	public static takePreservedBanReport(guildId: Snowflake, targetId: Snowflake): number | null {
		const key = this._banKey(guildId, targetId);
		const reservation = this._preservedBanReports.get(key);

		this._preservedBanReports.delete(key);

		return reservation && reservation.expiresAt > Date.now() ? reservation.reportId : null;
	}

	/**
	 * Retains a target message while Discord displays the report-reason modal.
	 *
	 * @param reporter The member opening the modal.
	 * @param message The target message supplied by Discord.
	 * @returns void
	 */
	public static createDraft(reporter: Member, message: Message): void {
		this._pruneDrafts();

		const key = this._draftKey(reporter.guildId, reporter.id, message.id);

		this._drafts.set(key, { message, expiresAt: Date.now() + DraftLifetime });

		while (this._drafts.size > MaximumDrafts) {
			const oldest = this._drafts.keys().next().value;
			if (oldest === undefined) break;

			this._drafts.delete(oldest);
		}
	}

	/**
	 * Takes a retained target message for one modal submission.
	 *
	 * @param guildId The guild containing the target message.
	 * @param reporterId The member who opened the modal.
	 * @param messageId The target message ID.
	 * @returns The retained message, or null when the draft expired or belongs elsewhere.
	 */
	public static takeDraft(
		guildId: Snowflake,
		reporterId: Snowflake,
		messageId: Snowflake
	): Message | null {
		const key = this._draftKey(guildId, reporterId, messageId);
		const draft = this._drafts.get(key);

		this._drafts.delete(key);

		return draft && draft.expiresAt > Date.now() ? draft.message : null;
	}

	/**
	 * Builds the map key for one modal draft.
	 *
	 * @param guildId The guild containing the message.
	 * @param reporterId The member who opened the modal.
	 * @param messageId The target message ID.
	 * @returns The stable draft key.
	 */
	private static _draftKey(
		guildId: Snowflake,
		reporterId: Snowflake,
		messageId: Snowflake
	): string {
		return `${guildId}:${reporterId}:${messageId}`;
	}

	/**
	 * Removes expired report modal drafts.
	 *
	 * @returns void
	 */
	private static _pruneDrafts(): void {
		const now = Date.now();

		for (const [key, draft] of this._drafts) {
			if (draft.expiresAt <= now) this._drafts.delete(key);
		}
	}
}

/**
 * Searches pending reports and renders one controller-owned page.
 *
 * @param data The search filter, page, and response context.
 * @returns The rendered search page.
 */
export async function searchReports(data: {
	config: GuildConfig;
	reviewer: Member;
	targetId: Snowflake | null;
	page: number;
}): Promise<ResponseRenderResult> {
	const { config, reviewer, targetId } = data;

	const reviewerVariables = createReviewerMemberVariables(reviewer);

	let query = database
		.selectFrom("MessageReport")
		.where("guild_id", "=", reviewer.guildId)
		.where("status", "=", MessageReportStatus.Pending);

	if (targetId) query = query.where("author_id", "=", targetId);

	const count = await query
		.select(expression => expression.fn.countAll<number>().as("count"))
		.executeTakeFirstOrThrow();

	const totalResults = Number(count.count);

	if (totalResults === 0)
		return config.render("message_report.search_empty", {
			...reviewerVariables,
			message_report_search_target_id: targetId
		});

	const totalPages = Math.ceil(totalResults / ReportsPerPage);
	const page = Math.min(Math.max(1, data.page), totalPages);
	const reports = await query
		.selectAll()
		.orderBy("reported_at", "desc")
		.limit(ReportsPerPage)
		.offset((page - 1) * ReportsPerPage)
		.execute();

	const results = reports.map(report => formatSearchResult(report)).join("\n\n");

	return config.render("message_report.search_results", {
		...reviewerVariables,
		message_report_search_results: results,
		message_report_search_target_id: targetId,
		message_report_search_page: page,
		message_report_search_total_pages: totalPages,
		message_report_search_total_results: totalResults,
		message_report_search_controller_id: reviewer.id,
		message_report_search_has_pagination: totalPages > 1,
		message_report_search_is_first_page: page === 1,
		message_report_search_is_last_page: page === totalPages
	});
}

/**
 * Renders a report-system leaderboard.
 *
 * @param data The leaderboard query and response context.
 * @returns The rendered leaderboard response.
 */
export async function renderLeaderboard(data: {
	config: GuildConfig;
	reviewer: Member;
	query: MessageReportLeaderboard;
}): Promise<ResponseRenderResult> {
	const { config, reviewer, query } = data;

	const title = {
		[MessageReportLeaderboard.Accuracy]: "Most Accurate Reporters",
		[MessageReportLeaderboard.Activity]: "Most Active Reporters",
		[MessageReportLeaderboard.Reported]: "Most Reported Users"
	}[query];

	const rows = await getLeaderboard(reviewer.guildId, query);
	const variables = {
		...createReviewerMemberVariables(reviewer),
		message_report_leaderboard_title: title,
		message_report_leaderboard_entries: rows
			.map((row, index) => {
				const suffix =
					query === MessageReportLeaderboard.Accuracy
						? ` - **${row.score}%** accurate (${row.count} reports)`
						: ` - **${row.count}** ${row.count === 1 ? "report" : "reports"}`;

				return `${index + 1}. <@${row.id}> (\`${row.id}\`)${suffix}`;
			})
			.join("\n")
	};

	return rows.length === 0
		? config.render("message_report.leaderboard_empty", variables)
		: config.render("message_report.leaderboard", variables);
}

/**
 * Formats one report for the compact search-results response.
 *
 * @param report The report to format.
 * @returns The report's compact Markdown representation.
 */
function formatSearchResult(report: MessageReport): string {
	const reason =
		report.report_reason?.replaceAll(/\s+/g, " ").slice(0, 180) || "No reason provided.";

	const reviewURL =
		report.review_channel_id && report.review_message_id
			? `https://discord.com/channels/${report.guild_id}/${report.review_channel_id}/${report.review_message_id}`
			: null;

	const header = `**#${report.id}** against <@${report.author_id}>`;
	const link = reviewURL ? ` - [Open report](${reviewURL})` : "";

	return `${header}${link}\n<t:${Math.floor(new Date(report.reported_at).getTime() / 1_000)}:f> - ${reason}`;
}

/**
 * Runs the selected report leaderboard query.
 *
 * @param guildId The guild whose report history should be queried.
 * @param query The leaderboard calculation to run.
 * @returns Up to five ranked leaderboard entries.
 */
async function getLeaderboard(
	guildId: Snowflake,
	query: MessageReportLeaderboard
): Promise<LeaderboardEntry[]> {
	if (query === MessageReportLeaderboard.Reported) {
		const result = await sql<LeaderboardEntry>`
				select author_id as id, count(*)::int as count, count(*)::int as score
				from "MessageReport"
				where guild_id = ${guildId}
				group by author_id
				order by count(*) desc
				limit 5
			`.execute(database);

		return result.rows;
	}

	const order =
		query === MessageReportLeaderboard.Accuracy
			? sql`score desc, count desc`
			: sql`count desc`;

	const result = await sql<LeaderboardEntry>`
			select
				reporter_id as id,
				count(*)::int as count,
				round(
					100.0 * count(*) filter (
						where status in (${MessageReportStatus.Resolved}, ${MessageReportStatus.AutoResolved})
					) / count(*)
				)::int as score
			from "MessageReport"
			cross join lateral unnest(array_prepend(reported_by, additional_reporters)) as reporter_id
			where guild_id = ${guildId}
			group by reporter_id
			order by ${order}
			limit 5
		`.execute(database);

	return result.rows;
}

/**
 * Returns one report scoped to a guild.
 *
 * @param reportId The report ID.
 * @param guildId The guild that owns the report.
 * @returns The report, or undefined when it does not exist.
 */
export async function getReport(
	reportId: number,
	guildId: Snowflake
): Promise<MessageReport | undefined> {
	return database
		.selectFrom("MessageReport")
		.selectAll()
		.where("id", "=", reportId)
		.where("guild_id", "=", guildId)
		.executeTakeFirst();
}

/**
 * Returns the pending report for one Discord message.
 *
 * @param guildId The guild containing the message.
 * @param messageId The reported Discord message ID.
 * @returns The pending report, or undefined when the message has none.
 */
export async function getPendingReport(
	guildId: Snowflake,
	messageId: Snowflake
): Promise<MessageReport | undefined> {
	return database
		.selectFrom("MessageReport")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("message_id", "=", messageId)
		.where("status", "=", MessageReportStatus.Pending)
		.executeTakeFirst();
}

/**
 * Deletes a report only while it is still pending.
 *
 * @param report The report to delete.
 * @returns A promise that resolves after the conditional deletion.
 */
export async function deletePendingReport(
	report: Pick<MessageReport, "guild_id" | "id">
): Promise<void> {
	await database
		.deleteFrom("MessageReport")
		.where("guild_id", "=", report.guild_id)
		.where("id", "=", report.id)
		.where("status", "=", MessageReportStatus.Pending)
		.executeTakeFirst();
}

/**
 * Publishes the webhook review message for a newly persisted report.
 *
 * @param config The guild configuration controlling the report webhook.
 * @param report The newly persisted report.
 * @param target The author of the reported message.
 * @returns The published report, or null when delivery failed.
 */
export async function publishReportReviewMessage(
	config: GuildConfig,
	report: MessageReport,
	target: User
): Promise<MessageReport | null> {
	const webhook = parseDiscordWebhookURL(config.data.message_reports.webhook?.url);

	if (!webhook && config.data.message_reports.webhook)
		BotErrorManager.record({
			code: "invalid_webhook",
			guildId: config.id,
			operation: "Deliver a report review message."
		});

	if (!webhook) return null;

	const current = (await getReport(report.id, report.guild_id)) ?? report;
	const response = renderPendingReview(config, current, target);

	if (response.status !== "ready") {
		if (response.status === "invalid")
			BotErrorManager.record({
				code: "invalid_response",
				guildId: config.id,
				operation: "Render a report review message.",
				responseKey: "message_report.review"
			});

		return null;
	}

	const message = await client
		.executeWebhook(webhook.id, webhook.token, {
			...prepareReviewPost(response.body, config.data.message_reports.notify_roles),
			wait: true
		})
		.catch(error => {
			captureError(error, "Deliver a message-report review message.", {
				guildId: config.id,
				channelId: config.data.message_reports.webhook?.channel_id
			});
			return null;
		});

	if (!message) return null;

	const published = await database
		.updateTable("MessageReport")
		.set({
			review_message_id: message.id,
			review_channel_id: message.channelId
		})
		.where("guild_id", "=", current.guild_id)
		.where("id", "=", current.id)
		.where("status", "=", MessageReportStatus.Pending)
		.returningAll()
		.executeTakeFirst();

	if (!published) {
		await client.deleteWebhookMessage(webhook.id, webhook.token, message.id).catch(error => {
			captureError(error, "Deliver a message-report review message.", {
				guildId: config.id,
				channelId: config.data.message_reports.webhook?.channel_id
			});
			return null;
		});
		return null;
	}

	const latest = (await getReport(published.id, published.guild_id)) ?? published;

	if (pendingReviewChanged(current, latest))
		await updatePendingReportReviewMessage(config, latest, target);

	return latest;
}

/**
 * Updates a pending report's webhook message from current database state.
 *
 * @param config The guild configuration controlling the report webhook.
 * @param report The current persisted report.
 * @param target The author of the reported message.
 * @returns The updated webhook message, or null when it could not be updated.
 */
export async function updatePendingReportReviewMessage(
	config: GuildConfig,
	report: MessageReport,
	target: User
): Promise<Message | null> {
	const webhook = parseDiscordWebhookURL(config.data.message_reports.webhook?.url);

	if (!webhook && config.data.message_reports.webhook)
		BotErrorManager.record({
			code: "invalid_webhook",
			guildId: config.id,
			operation: "Deliver a report review message."
		});
	if (!webhook || !report.review_message_id) return null;

	const reviewMessageId = report.review_message_id;
	const variables = createPendingReviewVariables(config, report, target);
	const response = config.render("message_report.review", variables);

	if (response.status === "invalid")
		BotErrorManager.record({
			code: "invalid_response",
			guildId: config.id,
			operation: "Render a report review message."
		});
	if (response.status !== "ready") return null;

	return editReviewMessage({
		guildId: config.id,
		responseKey: "message_report.review",
		operation: "Update a report review message.",
		body: response.body,
		renderDefault: () => config.renderDefault("message_report.review", variables),
		edit: body => client.editWebhookMessage(webhook.id, webhook.token, reviewMessageId, body)
	}).catch(error => {
		captureError(error, "Deliver a message-report review message.", {
			guildId: config.id,
			channelId: config.data.message_reports.webhook?.channel_id
		});
		return null;
	});
}

/**
 * Renders a pending review webhook body.
 *
 * @param config The guild configuration used to render the response.
 * @param report The current persisted report.
 * @param target The author of the reported message.
 * @returns The rendered pending-review response.
 */
function renderPendingReview(
	config: GuildConfig,
	report: MessageReport,
	target: User
): ResponseRenderResult {
	return config.render(
		"message_report.review",
		createPendingReviewVariables(config, report, target)
	);
}

/**
 * Creates the variables of a pending report's review message.
 *
 * @param config The guild configuration listing the roles to notify.
 * @param report The current persisted report.
 * @param target The author of the reported message.
 * @returns The pending-review variables.
 */
function createPendingReviewVariables(
	config: GuildConfig,
	report: MessageReport,
	target: User
): ResponseRenderVariables<"message_report.review"> {
	const mentions = config.data.message_reports.notify_roles
		.map(value => (value === "here" ? "@here" : `<@&${value}>`))
		.join(" ");

	return {
		...createTargetUserVariables(target),
		...createMessageReportVariables(report, null, mentions.length),
		message_report_notify_role_mentions: mentions || null
	};
}

/**
 * Logs a completed report, and updates or removes its webhook submission.
 *
 * @param config The guild configuration controlling review-message retention.
 * @param report The completed report.
 * @param responseKey The response used to render the completed state.
 * @param variables The complete reviewed-report variables.
 * @returns The updated webhook message, or null when it was removed or unavailable.
 */
export async function finishReportReviewMessage(
	config: GuildConfig,
	report: MessageReport,
	responseKey:
		| "message_report.reviewed_resolved"
		| "message_report.reviewed_disregarded"
		| "message_report.reviewed_auto_resolved"
		| "message_report.reviewed_auto_disregarded",
	variables: ResponseRenderVariables<"message_report.reviewed_resolved">
): Promise<Message | null> {
	await sendLog({ config, category: "reports", key: "logging.report_reviewed", variables });

	const webhook = parseDiscordWebhookURL(config.data.message_reports.webhook?.url);

	if (!webhook && config.data.message_reports.webhook)
		BotErrorManager.record({
			code: "invalid_webhook",
			guildId: config.id,
			operation: "Deliver a report review message."
		});
	if (!webhook || !report.review_message_id) return null;

	if (config.data.message_reports.delete_submission_on_review) {
		await client
			.deleteWebhookMessage(webhook.id, webhook.token, report.review_message_id)
			.catch(error => {
				captureError(error, "Deliver a message-report review message.", {
					guildId: config.id,
					channelId: config.data.message_reports.webhook?.channel_id
				});
				return null;
			});

		return null;
	}

	const reviewMessageId = report.review_message_id;
	const response = config.render(responseKey, variables);

	if (response.status === "invalid")
		BotErrorManager.record({
			code: "invalid_response",
			guildId: config.id,
			operation: "Render a report review message."
		});

	if (response.status !== "ready") return null;

	return editReviewMessage({
		guildId: config.id,
		responseKey,
		operation: "Finish a report review message.",
		body: response.body,
		renderDefault: () => config.renderDefault(responseKey, variables),
		edit: body => client.editWebhookMessage(webhook.id, webhook.token, reviewMessageId, body)
	}).catch(error => {
		captureError(error, "Deliver a message-report review message.", {
			guildId: config.id,
			channelId: config.data.message_reports.webhook?.channel_id
		});
		return null;
	});
}

/**
 * Checks whether mutable pending-review data changed during webhook publication.
 *
 * @param previous The report state used for the initial webhook message.
 * @param current The report state after the webhook message ID was persisted.
 * @returns Whether the newly posted webhook message requires reconciliation.
 */
function pendingReviewChanged(previous: MessageReport, current: MessageReport): boolean {
	return (
		previous.message_deleted !== current.message_deleted ||
		previous.message_deleted_by !== current.message_deleted_by ||
		previous.reference_deleted !== current.reference_deleted ||
		previous.reference_deleted_by !== current.reference_deleted_by ||
		previous.additional_reporters.length !== current.additional_reporters.length ||
		previous.additional_reporters.some(
			(reporterId, index) => reporterId !== current.additional_reporters[index]
		)
	);
}
