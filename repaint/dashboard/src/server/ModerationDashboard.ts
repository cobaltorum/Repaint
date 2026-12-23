import { createServerFn } from "@tanstack/react-start";
import {
	DashboardAuditFilter,
	DashboardEvidenceFilter,
	DashboardCaseQuery,
	DashboardLiveQuery,
	DashboardMemberQuery,
	DashboardMemberSearch,
	DashboardStatisticsDays,
	ageConfirmationEndpoint,
	auditExportEndpoint,
	auditLogEndpoint,
	deleteEvidenceEndpoint,
	evidenceEndpoint,
	banRequestEndpoint,
	caseEndpoint,
	caseContentEndpoint,
	casesEndpoint,
	confirmAgeEndpoint,
	deleteCaseMessagesEndpoint,
	deleteReportedMessageEndpoint,
	flagEndpoint,
	liveEndpoint,
	memberEndpoint,
	memberSearchEndpoint,
	moveCaseEndpoint,
	overviewEndpoint,
	punishCaseMemberEndpoint,
	punishReportedMemberEndpoint,
	removeAccountLinkEndpoint,
	reportEndpoint,
	reportContentEndpoint,
	reviewBanRequestEndpoint,
	reviewCaseEndpoint,
	reviewPlanEndpoint,
	reviewReportEndpoint,
	statisticsEndpoint,
	withdrawAgeEndpoint,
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
import { authorize, callBot, enforceRateLimit, requireCaller } from "./Bot";
import { requireSession, verifyMutation } from "./Session";

/**
 * A Discord ID.
 */
const GuildId = z.string().regex(/^\d{17,20}$/);

/**
 * A case, report, ban request, infraction, or evidence ID, counted from 1 in each server.
 */
const RecordId = z.number().int().min(1).max(2_147_483_647);

/**
 * Opens a server's moderation dashboard, which members with only moderation access can open too.
 */
export const loadModeration = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId }))
	.handler(async ({ data }) => {
		const { session, guild, canEditSettings, lockedCommands } = await authorize(
			data.guildId,
			false,
			"moderation"
		);

		await enforceRateLimit("moderation", session.id, { maximum: 30, window: 60_000 });

		return {
			server: { id: guild.id, name: guild.name, iconUrl: guild.iconUrl, canEditSettings },
			csrfToken: session.csrfToken,
			isLocked: lockedCommands !== null
		};
	});

/**
 * Reads the Overview: what waits for review, the last minute, how scanning stands, and what
 * Repaint did by itself.
 */
export const loadOverview = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId }))
	.handler(async ({ data }): Promise<DashboardOverview> => {
		const session = await requireCaller();

		await enforceRateLimit("overview", session.id, { maximum: 30, window: 60_000 });

		return callBot(overviewEndpoint, { guildId: data.guildId, actor: session.user.id });
	});

/**
 * Reads the flagged text of one case that the viewer may see. The bot checks their age
 * confirmation and their access to each message's channel.
 */
export const loadCaseContent = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, caseId: RecordId }))
	.handler(async ({ data }): Promise<DashboardCaseContent> => {
		const session = await requireCaller();
		await enforceRateLimit("case-content", session.id, { maximum: 60, window: 60_000 });
		return callBot(caseContentEndpoint, {
			guildId: data.guildId,
			actor: session.user.id,
			caseId: data.caseId
		});
	});

/**
 * Reads one member report, without anything its messages or its reporter say.
 */
export const loadReport = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, reportId: RecordId }))
	.handler(async ({ data }): Promise<DashboardReportDetail | null> => {
		const session = await requireCaller();
		await enforceRateLimit("case", session.id, { maximum: 120, window: 60_000 });
		return callBot(reportEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("case-content", session.id, { maximum: 60, window: 60_000 });
		return callBot(reportContentEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(reviewReportEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(deleteReportedMessageEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(punishReportedMemberEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(reviewBanRequestEndpoint, {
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
	.validator(z.object({ guildId: GuildId, requestId: RecordId }))
	.handler(async ({ data }): Promise<DashboardBanRequestDetail | null> => {
		const session = await requireCaller();
		await enforceRateLimit("case", session.id, { maximum: 120, window: 60_000 });
		return callBot(banRequestEndpoint, {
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
	caseId: RecordId
});

/**
 * Says what each thing the viewer can do to a case would do, without changing anything.
 */
export const loadReviewPlan = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, caseId: RecordId }))
	.handler(async ({ data }): Promise<DashboardReviewPlan> => {
		const session = await requireCaller();
		await enforceRateLimit("review-plan", session.id, { maximum: 90, window: 60_000 });
		return callBot(reviewPlanEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(reviewCaseEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(deleteCaseMessagesEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(flagEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(moveCaseEndpoint, {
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
	.validator(z.object({ guildId: GuildId, csrfToken: z.string().max(128), linkId: RecordId }))
	.handler(async ({ data }): Promise<DashboardReviewReply> => {
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(removeAccountLinkEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("review", session.id, { maximum: 30, window: 60_000 });
		return callBot(punishCaseMemberEndpoint, {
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
		return callBot(ageConfirmationEndpoint, { actor: session.user.id });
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("age-change", session.id, { maximum: 10, window: 60_000 });
		return callBot(confirmAgeEndpoint, {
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
		return callBot(withdrawAgeEndpoint, { actor: session.user.id });
	});

/**
 * Lists a page of a server's AI Auto Moderation cases, without flagged content.
 */
export const loadCases = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, query: DashboardCaseQuery }))
	.handler(async ({ data }): Promise<DashboardCaseList> => {
		const session = await requireCaller();
		await enforceRateLimit("cases", session.id, { maximum: 90, window: 60_000 });
		return callBot(casesEndpoint, {
			guildId: data.guildId,
			actor: session.user.id,
			query: data.query
		});
	});

/**
 * Reads one of a server's AI Auto Moderation cases, without flagged content.
 */
export const loadCase = createServerFn({ method: "GET" })
	.validator(z.object({ guildId: GuildId, caseId: RecordId }))
	.handler(async ({ data }): Promise<DashboardCaseDetail | null> => {
		const session = await requireCaller();
		await enforceRateLimit("case", session.id, { maximum: 120, window: 60_000 });
		return callBot(caseEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("live", session.id, { maximum: 40, window: 60_000 });
		return callBot(liveEndpoint, {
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
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("member-search", session.id, { maximum: 15, window: 60_000 });
		return callBot(memberSearchEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("member", session.id, { maximum: 60, window: 60_000 });
		return callBot(memberEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("statistics", session.id, { maximum: 20, window: 60_000 });
		return callBot(statisticsEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("audit-log", session.id, { maximum: 90, window: 60_000 });
		return callBot(auditLogEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("audit-export", session.id, { maximum: 5, window: 60_000 });
		return callBot(auditExportEndpoint, {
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
		const session = await requireCaller();
		await enforceRateLimit("evidence", session.id, { maximum: 90, window: 60_000 });
		return callBot(evidenceEndpoint, {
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
			ids: z.array(RecordId).min(1).max(100)
		})
	)
	.handler(async ({ data }): Promise<DashboardEvidenceDeletion> => {
		const session = await requireCaller(true);
		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("evidence-delete", session.id, { maximum: 30, window: 60_000 });
		return callBot(deleteEvidenceEndpoint, {
			guildId: data.guildId,
			actor: session.user.id,
			ids: data.ids
		});
	});
