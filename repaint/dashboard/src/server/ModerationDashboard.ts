import { createServerFn } from "@tanstack/react-start";
import {
	DashboardAuditFilter,
	DashboardEvidenceFilter,
	DashboardCaseQuery,
	DashboardLiveQuery,
	DashboardMemberQuery,
	DashboardMemberSearch,
	DashboardStatisticsDays,
	rpcRequestAgeConfirmation,
	rpcRequestAuditExport,
	rpcRequestAuditLog,
	rpcRequestDeleteEvidence,
	rpcRequestEvidence,
	rpcRequestBanRequest,
	rpcRequestCase,
	rpcRequestCaseContent,
	rpcRequestCases,
	rpcRequestConfirmAge,
	rpcRequestDeleteCaseMessages,
	rpcRequestDeleteReportedMessage,
	rpcRequestFlag,
	rpcRequestLive,
	rpcRequestMember,
	rpcRequestMemberSearch,
	rpcRequestMoveCase,
	rpcRequestOverview,
	rpcRequestPunishCaseMember,
	rpcRequestPunishReportedMember,
	rpcRequestRemoveAccountLink,
	rpcRequestReport,
	rpcRequestReportContent,
	rpcRequestReviewBanRequest,
	rpcRequestReviewCase,
	rpcRequestReviewPlan,
	rpcRequestReviewReport,
	rpcRequestStatistics,
	rpcRequestWithdrawAge,
	type DashboardAgeConfirmation,
	type DashboardAuditExport,
	type DashboardAuditLog,
	type DashboardEvidenceDeletion,
	type DashboardEvidenceList,
	type DashboardBanRequestDetail,
	type DashboardCaseContent,
	type DashboardCaseDetail,
	type DashboardCaseList,
	type DashboardLive,
	type DashboardMember,
	type DashboardOverview,
	type DashboardPerson,
	type DashboardReportContent,
	type DashboardReportDetail,
	type DashboardReviewPlan,
	type DashboardReviewReply,
	type DashboardStatistics
} from "@repaint/dashboard-contracts";
import { z } from "zod";
import { authorize, callBot, enforceRateLimit } from "./Bot";
import { requireSession, verifyMutation } from "./Session";

/**
 * A Discord ID.
 */
const GuildId = z.string().regex(/^\d{17,20}$/);

/**
 * A case, report, or ban request's ID.
 */
const RecordId = z.string().regex(/^\d{1,20}$/);

/**
 * Opens a server's moderation dashboard, which members with only moderation access can open too.
 */
export const loadModeration = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId }))
	.handler(async ({ data }) => {
		const { session, guild, canEditSettings } = await authorize(
			data.guildId,
			false,
			"moderation"
		);

		await enforceRateLimit("moderation", session.id, { maximum: 30, window: 60_000 });

		return {
			server: { id: guild.id, name: guild.name, iconUrl: guild.iconUrl, canEditSettings },
			csrfToken: session.csrfToken
		};
	});

/**
 * Reads the Overview: what waits for review, the last minute, how scanning stands, and what
 * Repaint did by itself.
 */
export const loadOverview = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId }))
	.handler(async ({ data }): Promise<DashboardOverview> => {
		const { session } = await authorize(data.guildId, false, "moderation");

		await enforceRateLimit("overview", session.id, { maximum: 30, window: 60_000 });

		return callBot(rpcRequestOverview, { guildId: data.guildId, actor: session.user.id });
	});

/**
 * Reads the flagged text of one case that the viewer may see. The bot checks their age
 * confirmation and their access to each message's channel.
 */
export const loadCaseContent = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, caseId: z.string().regex(/^\d{1,20}$/) }))
	.handler(async ({ data }): Promise<DashboardCaseContent> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("case-content", session.id, { maximum: 60, window: 60_000 });
		return callBot(rpcRequestCaseContent, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId
		});
	});

/**
 * Reads one member report, without anything its messages or its reporter say.
 */
export const loadReport = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, reportId: z.string().regex(/^\d{1,20}$/) }))
	.handler(async ({ data }): Promise<DashboardReportDetail | null> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("case", session.id, { maximum: 120, window: 60_000 });
		return callBot(rpcRequestReport, {
			guildId: data.guildId,
			actor: session.user.id,
			reportId: data.reportId
		});
	});

/**
 * Reads a waiting report's text, where the viewer may see it. The bot checks their age
 * confirmation and their access to each message's channel.
 */
export const loadReportContent = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, reportId: RecordId }))
	.handler(async ({ data }): Promise<DashboardReportContent> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("case-content", session.id, { maximum: 60, window: 60_000 });
		return callBot(rpcRequestReportContent, {
			guildId: data.guildId,
			actor: session.user.id,
			reportId: data.reportId
		});
	});

/**
 * A report a viewer acts on, with the session's token for changes.
 */
const ReportChange = z.object({
	guildId: GuildId,
	csrfToken: z.string().max(128),
	reportId: RecordId
});

/**
 * Resolves a member report, or disregards it, as the viewer.
 */
export const reviewReport = createServerFn({ method: "POST" })
	.validator(ReportChange.extend({ action: z.enum(["resolve", "disregard"]) }))
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestReviewReport, {
			guildId: data.guildId,
			actor: session.user.id,
			reportId: data.reportId,
			action: data.action
		});
	});

/**
 * Deletes a reported message, or the one it replied to, as the viewer.
 */
export const deleteReportedMessage = createServerFn({ method: "POST" })
	.validator(ReportChange.extend({ which: z.enum(["original", "reference"]) }))
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestDeleteReportedMessage, {
			guildId: data.guildId,
			actor: session.user.id,
			reportId: data.reportId,
			which: data.which
		});
	});

/**
 * Punishes a report's author as the viewer.
 */
export const punishReportedMember = createServerFn({ method: "POST" })
	.validator(
		ReportChange.extend({
			action: z.enum(["Warn", "Mute", "Kick", "Ban"]),
			reason: z.string().max(1_024).nullable(),
			duration: z.string().max(32).nullable()
		})
	)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestPunishReportedMember, {
			guildId: data.guildId,
			actor: session.user.id,
			reportId: data.reportId,
			action: data.action,
			reason: data.reason,
			duration: data.duration
		});
	});

/**
 * Accepts a ban request, denies it, or disregards it, as the viewer.
 */
export const reviewBanRequest = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			requestId: RecordId,
			action: z.enum(["accept", "deny", "disregard"]),
			reason: z.string().max(1_024).nullable()
		})
	)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestReviewBanRequest, {
			guildId: data.guildId,
			actor: session.user.id,
			requestId: data.requestId,
			action: data.action,
			reason: data.reason
		});
	});

/**
 * Reads one ban request.
 */
export const loadBanRequest = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, requestId: z.string().regex(/^\d{1,20}$/) }))
	.handler(async ({ data }): Promise<DashboardBanRequestDetail | null> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("case", session.id, { maximum: 120, window: 60_000 });
		return callBot(rpcRequestBanRequest, {
			guildId: data.guildId,
			actor: session.user.id,
			requestId: data.requestId
		});
	});

/**
 * A case a viewer acts on, with the session's token for changes.
 */
const CaseChange = z.object({
	guildId: GuildId,
	csrfToken: z.string().max(128),
	caseId: z.string().regex(/^\d{1,20}$/)
});

/**
 * Says what each thing the viewer can do to a case would do, without changing anything.
 */
export const loadReviewPlan = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, caseId: z.string().regex(/^\d{1,20}$/) }))
	.handler(async ({ data }): Promise<DashboardReviewPlan> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("review-plan", session.id, { maximum: 90, window: 60_000 });
		return callBot(rpcRequestReviewPlan, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId
		});
	});

/**
 * Confirms a case, or marks it a false positive. Confirming says what the viewer was told it would
 * be, and the bot refuses when that has changed.
 */
export const reviewCase = createServerFn({ method: "POST" })
	.validator(
		CaseChange.extend({
			verdict: z.enum(["confirm", "dismiss"]),
			expected: z.enum(["full", "deletions_only"]).optional()
		})
	)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestReviewCase, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId,
			verdict: data.verdict,
			expected: data.expected
		});
	});

/**
 * Deletes a case's flagged messages as the viewer.
 */
export const deleteCaseMessages = createServerFn({ method: "POST" })
	.validator(CaseChange)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestDeleteCaseMessages, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId
		});
	});

/**
 * Flags a member or one of their messages to a flow as the viewer.
 */
export const flagToFlow = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			flowId: z.string().max(32),
			target: z.string().max(200),
			reason: z.string().max(500).nullable()
		})
	)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestFlag, {
			guildId: data.guildId,
			actor: session.user.id,
			flowId: data.flowId,
			target: data.target,
			reason: data.reason
		});
	});

/**
 * Moves an open case to another flow as the viewer.
 */
export const moveCase = createServerFn({ method: "POST" })
	.validator(CaseChange.extend({ flowId: z.string().max(32) }))
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestMoveCase, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId,
			flowId: data.flowId
		});
	});

/**
 * Removes a link between two accounts as the viewer.
 */
export const removeAccountLink = createServerFn({ method: "POST" })
	.validator(
		z.object({ guildId: GuildId, csrfToken: z.string().max(128), linkId: z.string().max(32) })
	)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestRemoveAccountLink, {
			guildId: data.guildId,
			actor: session.user.id,
			linkId: data.linkId
		});
	});

/**
 * Punishes a case's member as the viewer.
 */
export const punishCaseMember = createServerFn({ method: "POST" })
	.validator(
		CaseChange.extend({
			action: z.enum(["Warn", "Mute", "Kick", "Ban"]),
			reason: z.string().max(1_024).nullable(),
			duration: z.string().max(32).nullable()
		})
	)
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestPunishCaseMember, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId,
			action: data.action,
			reason: data.reason,
			duration: data.duration
		});
	});

/**
 * Reads whether the signed-in user has confirmed their age.
 */
export const loadAgeConfirmation = createServerFn({ method: "GET" }).handler(
	async (): Promise<DashboardAgeConfirmation> => {
		const session = await requireSession();
		await enforceRateLimit("age", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestAgeConfirmation, { actor: session.user.id });
	}
);

/**
 * Records the signed-in user's own age confirmation, from a server they may moderate.
 */
export const confirmAge = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			version: z.number().int().min(1).max(1_000_000)
		})
	)
	.handler(async ({ data }): Promise<DashboardAgeConfirmation> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("age-change", session.id, { maximum: 10, window: 60_000 });
		return callBot(rpcRequestConfirmAge, {
			guildId: data.guildId,
			actor: session.user.id,
			version: data.version
		});
	});

/**
 * Withdraws the signed-in user's own age confirmation. It takes no server, so anyone can withdraw
 * theirs.
 */
export const withdrawAge = createServerFn({ method: "POST" })
	.validator(z.object({ csrfToken: z.string().max(128) }))
	.handler(async ({ data }): Promise<DashboardAgeConfirmation> => {
		const session = await requireSession();
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("age-change", session.id, { maximum: 10, window: 60_000 });
		return callBot(rpcRequestWithdrawAge, { actor: session.user.id });
	});

/**
 * Lists a page of a server's AI Auto Moderation cases, without flagged content.
 */
export const loadCases = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, query: DashboardCaseQuery }))
	.handler(async ({ data }): Promise<DashboardCaseList> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("cases", session.id, { maximum: 90, window: 60_000 });
		return callBot(rpcRequestCases, {
			guildId: data.guildId,
			actor: session.user.id,
			query: data.query
		});
	});

/**
 * Reads one of a server's AI Auto Moderation cases, without flagged content.
 */
export const loadCase = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, caseId: z.string().regex(/^\d{1,20}$/) }))
	.handler(async ({ data }): Promise<DashboardCaseDetail | null> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("case", session.id, { maximum: 120, window: 60_000 });
		return callBot(rpcRequestCase, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId
		});
	});

/**
 * Reads a server's Live page for the moderation dashboard, which asks every few seconds.
 */
export const loadLive = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, query: DashboardLiveQuery }))
	.handler(async ({ data }): Promise<DashboardLive> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("live", session.id, { maximum: 40, window: 60_000 });
		return callBot(rpcRequestLive, {
			guildId: data.guildId,
			actor: session.user.id,
			query: data.query
		});
	});

/**
 * Finds members by name, ID, or mention for one of the server's moderators. Each search asks
 * Discord, so it has a limit of its own.
 */
export const findMembers = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			search: DashboardMemberSearch
		})
	)
	.handler(async ({ data }): Promise<readonly DashboardPerson[]> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("member-search", session.id, { maximum: 15, window: 60_000 });
		return callBot(rpcRequestMemberSearch, {
			guildId: data.guildId,
			actor: session.user.id,
			search: data.search
		});
	});

/**
 * Reads a member's page and one of its sections for one of the server's moderators.
 */
export const loadMember = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, query: DashboardMemberQuery }))
	.handler(async ({ data }): Promise<DashboardMember> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("member", session.id, { maximum: 60, window: 60_000 });
		return callBot(rpcRequestMember, {
			guildId: data.guildId,
			actor: session.user.id,
			query: data.query
		});
	});

/**
 * Reads a server's Statistics for one of its moderators.
 */
export const loadStatistics = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, days: DashboardStatisticsDays }))
	.handler(async ({ data }): Promise<DashboardStatistics> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("statistics", session.id, { maximum: 20, window: 60_000 });
		return callBot(rpcRequestStatistics, {
			guildId: data.guildId,
			actor: session.user.id,
			days: data.days
		});
	});

/**
 * Lists a page of a server's audit log for the moderation dashboard.
 */
export const loadAuditLog = createServerFn({ method: "GET" })
	.validator(
		z.object({
			guildId: GuildId,
			filter: DashboardAuditFilter,
			page: z.number().int().min(1).max(100_000)
		})
	)
	.handler(async ({ data }): Promise<DashboardAuditLog> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("audit-log", session.id, { maximum: 90, window: 60_000 });
		return callBot(rpcRequestAuditLog, {
			guildId: data.guildId,
			actor: session.user.id,
			filter: data.filter,
			page: data.page
		});
	});

/**
 * Writes a server's matching audit log entries as a CSV file.
 */
export const exportAuditLog = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, filter: DashboardAuditFilter }))
	.handler(async ({ data }): Promise<DashboardAuditExport> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("audit-export", session.id, { maximum: 5, window: 60_000 });
		return callBot(rpcRequestAuditExport, {
			guildId: data.guildId,
			actor: session.user.id,
			filter: data.filter
		});
	});

/**
 * Lists a page of a server's infraction evidence for the moderation dashboard.
 */
export const loadEvidence = createServerFn({ method: "GET" })
	.validator(
		z.object({
			guildId: GuildId,
			filter: DashboardEvidenceFilter,
			page: z.number().int().min(1).max(100_000)
		})
	)
	.handler(async ({ data }): Promise<DashboardEvidenceList> => {
		const { session } = await authorize(data.guildId, false, "moderation");
		await enforceRateLimit("evidence", session.id, { maximum: 90, window: 60_000 });
		return callBot(rpcRequestEvidence, {
			guildId: data.guildId,
			actor: session.user.id,
			filter: data.filter,
			page: data.page
		});
	});

/**
 * Deletes infraction evidence as the viewer, who the bot checks may manage evidence.
 */
export const deleteEvidence = createServerFn({ method: "POST" })
	.validator(
		z.object({
			guildId: GuildId,
			csrfToken: z.string().max(128),
			ids: z
				.array(z.string().regex(/^\d{17,20}$/))
				.min(1)
				.max(100)
		})
	)
	.handler(async ({ data }): Promise<DashboardEvidenceDeletion> => {
		const { session } = await authorize(data.guildId, true, "moderation");
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("evidence-delete", session.id, { maximum: 30, window: 60_000 });
		return callBot(rpcRequestDeleteEvidence, {
			guildId: data.guildId,
			actor: session.user.id,
			ids: data.ids
		});
	});
