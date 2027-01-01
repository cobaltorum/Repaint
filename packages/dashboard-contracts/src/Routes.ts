// Every route the core answers in backend/core/src/lib/dashboard. Change both together.
import type {
	ConfigDocument,
	DashboardAgeConfirmation,
	DashboardAuditExport,
	DashboardAuditLog,
	DashboardBanRequestDetail,
	DashboardBotErrors,
	DashboardCaseContent,
	DashboardCaseDetail,
	DashboardCaseList,
	DashboardConfigView,
	DashboardCustomCommandRun,
	DashboardDeveloperGuild,
	DashboardDeveloperMode,
	DashboardEvidenceDeletion,
	DashboardEvidenceList,
	DashboardFlowTest,
	DashboardGuildAccess,
	DashboardGuildAvailability,
	DashboardKeyPreview,
	DashboardLive,
	DashboardMember,
	DashboardOverview,
	DashboardPatternTest,
	DashboardPerson,
	DashboardPluginKeyReply,
	DashboardPluginWebhookReply,
	DashboardPlugins,
	DashboardRedemption,
	DashboardReportContent,
	DashboardReportDetail,
	DashboardReviewPlan,
	DashboardReviewReply,
	DashboardStatistics,
	DashboardWebhook,
	GuildState,
	NativeAutomodRuleSummary
} from "./index.js";

/**
 * Every route the bot answers for the dashboard, by method and path.
 */
export interface BotRoutes {
	"POST /guilds": {
		params: Record<string, never>;
		input: { guildIds: string[] };
		output: DashboardGuildAvailability[];
	};
	"GET /account/age-confirmation": {
		params: Record<string, never>;
		input: Record<string, never>;
		output: { confirmedAt: number | null };
	};
	"DELETE /account/age-confirmation": {
		params: Record<string, never>;
		input: Record<string, never>;
		output: { confirmedAt: null };
	};
	"GET /account/developer-guilds": {
		params: Record<string, never>;
		input: Record<string, never>;
		output: DashboardDeveloperGuild[];
	};
	"POST /account/developer-mode": {
		params: Record<string, never>;
		input: { isOn?: boolean | undefined };
		output: DashboardDeveloperMode;
	};
	"GET /guilds/:guildId/access": {
		params: { guildId: string };
		input: { grantsOnly?: boolean | undefined; fresh?: boolean | undefined };
		output: DashboardGuildAccess;
	};
	"POST /guilds/:guildId/age-confirmation": {
		params: { guildId: string };
		input: { version: number };
		output: DashboardAgeConfirmation;
	};
	"GET /guilds/:guildId/audit-log": {
		params: { guildId: string };
		input: {
			filter: {
				kind?: "Punishment" | "Deletion" | "Review" | "Lock" | "Change" | undefined;
				actorType?:
					| "Moderator"
					| "Flow"
					| "Automod"
					| "Threshold"
					| "JoinProtection"
					| "Repaint"
					| undefined;
				moderatorId?: string | undefined;
				memberId?: string | undefined;
				from?: number | undefined;
				before?: number | undefined;
			};
			page: number;
		};
		output: DashboardAuditLog;
	};
	"GET /guilds/:guildId/automod-rules": {
		params: { guildId: string };
		input: Record<string, never>;
		output: NativeAutomodRuleSummary[];
	};
	"GET /guilds/:guildId/cases": {
		params: { guildId: string };
		input: {
			query: {
				view: "queue" | "history";
				sort: "score" | "oldest" | "newest";
				page: number;
				show?: "case" | "report" | "ban_request" | undefined;
				flowId?: string | undefined;
				source?: "Content" | "Risk" | "Report" | "Plugin" | undefined;
				status?:
					| "Open"
					| "Confirmed"
					| "Dismissed"
					| "AutoResolved"
					| "Expired"
					| undefined;
				memberId?: string | undefined;
				openedFrom?: number | undefined;
				openedBefore?: number | undefined;
			};
		};
		output: DashboardCaseList;
	};
	"GET /guilds/:guildId/config": {
		params: { guildId: string };
		input: Record<string, never>;
		output: DashboardConfigView;
	};
	"PUT /guilds/:guildId/config": {
		params: { guildId: string };
		input: { config: unknown; revision: string };
		output: ConfigDocument;
	};
	"GET /guilds/:guildId/errors": {
		params: { guildId: string };
		input: { cursor?: string | undefined };
		output: DashboardBotErrors;
	};
	"DELETE /guilds/:guildId/errors": {
		params: { guildId: string };
		input: { ids: string[] | null };
		output: { deleted: number };
	};
	"GET /guilds/:guildId/evidence": {
		params: { guildId: string };
		input: {
			filter: {
				targetId?: string | undefined;
				authorId?: string | undefined;
				infractionId?: number | undefined;
			};
			page: number;
		};
		output: DashboardEvidenceList;
	};
	"DELETE /guilds/:guildId/evidence": {
		params: { guildId: string };
		input: { ids: number[] };
		output: DashboardEvidenceDeletion;
	};
	"POST /guilds/:guildId/flags": {
		params: { guildId: string };
		input: { flowId: string; target: string; reason: string | null };
		output: DashboardReviewReply;
	};
	"GET /guilds/:guildId/live": {
		params: { guildId: string };
		input: {
			query: {
				page: number;
				after: { second: number; minute: number };
				source?: "Content" | "Risk" | "Report" | "Plugin" | undefined;
				channelId?: string | undefined;
			};
		};
		output: DashboardLive;
	};
	"GET /guilds/:guildId/members": {
		params: { guildId: string };
		input: { search: string };
		output: readonly DashboardPerson[];
	};
	"GET /guilds/:guildId/names": {
		params: { guildId: string };
		input: { userIds: string[] };
		output: readonly DashboardPerson[];
	};
	"GET /guilds/:guildId/overview": {
		params: { guildId: string };
		input: Record<string, never>;
		output: DashboardOverview;
	};
	"POST /guilds/:guildId/plan-key": {
		params: { guildId: string };
		input: { code: string };
		output: DashboardRedemption | null;
	};
	"GET /guilds/:guildId/plugins": {
		params: { guildId: string };
		input: Record<string, never>;
		output: DashboardPlugins;
	};
	"GET /guilds/:guildId/state": {
		params: { guildId: string };
		input: Record<string, never>;
		output: GuildState;
	};
	"GET /guilds/:guildId/statistics": {
		params: { guildId: string };
		input: { days: 7 | 30 | 90 | 365 };
		output: DashboardStatistics;
	};
	"POST /guilds/:guildId/webhooks": {
		params: { guildId: string };
		input: { channelId: string; ageRestricted?: boolean | undefined };
		output: DashboardWebhook;
	};
	"DELETE /guilds/:guildId/account-links/:linkId": {
		params: { guildId: string; linkId: string | number };
		input: Record<string, never>;
		output: DashboardReviewReply;
	};
	"DELETE /guilds/:guildId/alt-patterns/:patternId/links": {
		params: { guildId: string; patternId: string | number };
		input: Record<string, never>;
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/alt-patterns/test": {
		params: { guildId: string };
		input: { pattern: string; text: string };
		output: DashboardPatternTest;
	};
	"GET /guilds/:guildId/audit-log/export": {
		params: { guildId: string };
		input: {
			filter: {
				kind?: "Punishment" | "Deletion" | "Review" | "Lock" | "Change" | undefined;
				actorType?:
					| "Moderator"
					| "Flow"
					| "Automod"
					| "Threshold"
					| "JoinProtection"
					| "Repaint"
					| undefined;
				moderatorId?: string | undefined;
				memberId?: string | undefined;
				from?: number | undefined;
				before?: number | undefined;
			};
		};
		output: DashboardAuditExport;
	};
	"POST /guilds/:guildId/ban-requests/:requestId/review": {
		params: { guildId: string; requestId: string | number };
		input: { action: "accept" | "deny" | "disregard"; reason: string | null };
		output: DashboardReviewReply;
	};
	"GET /guilds/:guildId/ban-requests/:requestId": {
		params: { guildId: string; requestId: string | number };
		input: Record<string, never>;
		output: DashboardBanRequestDetail | null;
	};
	"GET /guilds/:guildId/cases/:caseId/content": {
		params: { guildId: string; caseId: string | number };
		input: Record<string, never>;
		output: DashboardCaseContent;
	};
	"DELETE /guilds/:guildId/cases/:caseId/messages": {
		params: { guildId: string; caseId: string | number };
		input: Record<string, never>;
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/cases/:caseId/move": {
		params: { guildId: string; caseId: string | number };
		input: { flowId: string };
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/cases/:caseId/punishment": {
		params: { guildId: string; caseId: string | number };
		input: {
			action: "Warn" | "Mute" | "Kick" | "Ban";
			reason: string | null;
			duration: string | null;
		};
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/cases/:caseId/review": {
		params: { guildId: string; caseId: string | number };
		input: {
			verdict: "confirm" | "dismiss";
			expected?: "full" | "deletions_only" | undefined;
		};
		output: DashboardReviewReply;
	};
	"GET /guilds/:guildId/cases/:caseId/review-plan": {
		params: { guildId: string; caseId: string | number };
		input: Record<string, never>;
		output: DashboardReviewPlan;
	};
	"GET /guilds/:guildId/cases/:caseId": {
		params: { guildId: string; caseId: string | number };
		input: Record<string, never>;
		output: DashboardCaseDetail | null;
	};
	"GET /guilds/:guildId/custom-commands/:commandName/runs": {
		params: { guildId: string; commandName: string | number };
		input: Record<string, never>;
		output: DashboardCustomCommandRun[];
	};
	"POST /guilds/:guildId/flows/test": {
		params: { guildId: string };
		input: { detection: string };
		output: DashboardFlowTest;
	};
	"GET /guilds/:guildId/members/:memberId": {
		params: { guildId: string; memberId: string | number };
		input: {
			page: number;
			section: "signals" | "cases" | "infractions" | "notes" | "names" | "links";
		};
		output: DashboardMember;
	};
	"POST /guilds/:guildId/plan-key/preview": {
		params: { guildId: string };
		input: { code: string };
		output: DashboardKeyPreview | null;
	};
	"POST /guilds/:guildId/plugin-keys/:keyId/rotate": {
		params: { guildId: string; keyId: string | number };
		input: { overlapHours: number };
		output: DashboardPluginKeyReply;
	};
	"DELETE /guilds/:guildId/plugin-keys/:keyId": {
		params: { guildId: string; keyId: string | number };
		input: Record<string, never>;
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/plugins/:appId/keys": {
		params: { guildId: string; appId: string | number };
		input: { name: string; kinds: string[]; requestsPerMinute: number | null };
		output: DashboardPluginKeyReply;
	};
	"PUT /guilds/:guildId/plugins/:appId/webhook": {
		params: { guildId: string; appId: string | number };
		input: { url: string };
		output: DashboardPluginWebhookReply;
	};
	"DELETE /guilds/:guildId/plugins/:appId/webhook": {
		params: { guildId: string; appId: string | number };
		input: Record<string, never>;
		output: DashboardReviewReply;
	};
	"GET /guilds/:guildId/reports/:reportId/content": {
		params: { guildId: string; reportId: string | number };
		input: Record<string, never>;
		output: DashboardReportContent;
	};
	"DELETE /guilds/:guildId/reports/:reportId/message": {
		params: { guildId: string; reportId: string | number };
		input: { which: "original" | "reference" };
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/reports/:reportId/punishment": {
		params: { guildId: string; reportId: string | number };
		input: {
			action: "Warn" | "Mute" | "Kick" | "Ban";
			reason: string | null;
			duration: string | null;
		};
		output: DashboardReviewReply;
	};
	"POST /guilds/:guildId/reports/:reportId/review": {
		params: { guildId: string; reportId: string | number };
		input: { action: "disregard" | "resolve" };
		output: DashboardReviewReply;
	};
	"GET /guilds/:guildId/reports/:reportId": {
		params: { guildId: string; reportId: string | number };
		input: Record<string, never>;
		output: DashboardReportDetail | null;
	};
}
