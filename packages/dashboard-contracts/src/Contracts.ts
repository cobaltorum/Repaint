import { defineContract, snowflakeShard } from "@repaint/rpc/contract";
import { z } from "zod";

import type { DashboardBotErrors } from "./BotErrors.js";
import type { DashboardAgeConfirmation } from "./AgeConfirmation.js";
import type { DashboardDeveloperMode } from "./DeveloperMode.js";
import { DashboardLiveQuery, type DashboardLive, type DashboardOverview } from "./Live.js";
import { DashboardStatisticsDays, type DashboardStatistics } from "./Statistics.js";
import { DashboardMemberQuery, DashboardMemberSearch, type DashboardMember } from "./Members.js";
import type {
	DashboardPluginKeyReply,
	DashboardPluginWebhookReply,
	DashboardPlugins
} from "./Plugins.js";
import {
	DashboardEvidenceFilter,
	type DashboardEvidenceDeletion,
	type DashboardEvidenceList
} from "./Evidence.js";
import {
	DashboardAuditFilter,
	type DashboardAuditExport,
	type DashboardAuditLog
} from "./Audit.js";
import {
	DASHBOARD_CASE_PUNISHMENTS,
	DASHBOARD_CASE_VERDICTS,
	DashboardCaseQuery,
	type DashboardBanRequestDetail,
	type DashboardCaseContent,
	type DashboardCaseDetail,
	type DashboardCaseList,
	type DashboardReportContent,
	type DashboardReportDetail,
	type DashboardReviewPlan,
	type DashboardReviewReply,
	type DashboardFlowTest,
	type DashboardPatternTest,
	type DashboardPerson
} from "./Cases.js";
import type { DashboardCustomCommandRun } from "./CustomCommandRuns.js";
import type { DashboardKeyPreview, DashboardPlan, DashboardRedemption } from "./Plan.js";
import type { ConfigDocument, GuildState, NativeAutomodRuleSummary } from "./Protocol.js";

/**
 * A Discord ID.
 */
const Snowflake = z.string().regex(/^\d{17,20}$/);

/** A record's ID, which counts up from 1 in each server and fits a PostgreSQL integer. */
const RecordId = z.number().int().min(1).max(2_147_483_647);

/**
 * The guild a call is about and the signed-in user making it. The bot checks the user's access.
 */
const GuildRequest = z.object({
	/**
	 * The guild whose cache or configuration is accessed.
	 */
	guildId: Snowflake,

	/**
	 * The signed-in user's Discord ID, supplied by the trusted dashboard backend.
	 */
	actor: Snowflake
});

/**
 * The signed-in user, for a call about their own account rather than a guild.
 */
const AccountRequest = z.object({
	/**
	 * The signed-in user's Discord ID, supplied by the trusted dashboard backend.
	 */
	actor: Snowflake
});

/**
 * A saved configuration's SHA-256, used to reject stale drafts.
 */
const Revision = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * A key as typed.
 */
const KeyCode = z.string().min(1).max(64);

/**
 * Sends a guild's calls to the worker that owns the guild's shard.
 */
const BY_GUILD = snowflakeShard((request: { guildId: string }) => request.guildId);

/**
 * Asks every worker which of the given guilds it has. Use with broadcast.
 */
export const rpcRequestGuilds = defineContract({
	topic: "dashboard.guilds",
	request: z.object({ guildIds: z.array(Snowflake).max(250) }),
	response: z.array(
		z.object({
			id: z.string(),
			available: z.boolean(),

			/**
			 * Whether the guild moved from v1.
			 */
			isFromV1: z.boolean().default(false)
		})
	)
});

/**
 * Reads the guild's identity, channels and roles from the worker's cache.
 */
export const rpcRequestGuildState = defineContract({
	topic: "dashboard.guildState",
	request: GuildRequest,
	response: z.custom<GuildState>(),
	route: BY_GUILD
});

/**
 * Checks whether the user may edit the guild's settings, open its moderation dashboard, and change
 * its access grants.
 */
export const rpcRequestGuildAccess = defineContract({
	topic: "dashboard.guildAccess",
	request: GuildRequest.extend({
		/**
		 * Skips users who couldn't have an explicit grant, for the server selector.
		 */
		grantsOnly: z.boolean().optional(),

		/**
		 * Checks Discord again instead of using cached membership and roles.
		 */
		fresh: z.boolean().optional()
	}),
	response: z.object({
		allowed: z.boolean(),
		canModerate: z.boolean(),
		canManageAccess: z.boolean(),

		/**
		 * The commands whose v1 permissions must be synced before Repaint does anything in the
		 * server, or null when it isn't locked.
		 */
		lockedCommands: z.array(z.string()).nullable().default(null),

		/**
		 * The server as Discord names it, when the user's access comes from developer mode, or
		 * null. They may not be in it, so the dashboard can't name it itself.
		 */
		developer: z
			.object({ name: z.string(), icon: z.string().nullable() })
			.nullable()
			.default(null)
	}),
	route: BY_GUILD
});

/**
 * Reads whether the signed-in user may use developer mode and has it on, or turns it on or off.
 * It takes no server, and any worker can answer.
 */
export const rpcRequestDeveloperMode = defineContract({
	topic: "dashboard.developerMode",
	request: AccountRequest.extend({
		/**
		 * Turns it on or off. Without it, nothing changes.
		 */
		isOn: z.boolean().optional()
	}),
	response: z.custom<DashboardDeveloperMode>()
});

/**
 * Asks every worker for all of its guilds, for a developer with developer mode on. Anyone else
 * gets none. Use with broadcast.
 */
export const rpcRequestDeveloperGuilds = defineContract({
	topic: "dashboard.developerGuilds",
	request: AccountRequest,
	response: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			icon: z.string().nullable(),
			available: z.boolean()
		})
	)
});

/**
 * Reads the command permissions a locked server had in v1, as they can be set again now: under its
 * commands' new IDs, without roles, members and channels that are gone.
 */
export const rpcRequestSavedPermissions = defineContract({
	topic: "dashboard.savedPermissions",
	request: GuildRequest,
	response: z.array(
		z.object({
			id: Snowflake,
			name: z.string(),
			permissions: z.array(
				z.object({ id: Snowflake, type: z.number().int(), permission: z.boolean() })
			)
		})
	),
	route: BY_GUILD
});

/**
 * Unlocks a server once Discord shows every saved permission is set, or right away to start without
 * them.
 */
export const rpcRequestUnlockServer = defineContract({
	topic: "dashboard.unlockServer",
	request: GuildRequest.extend({
		/** Whether to leave the saved permissions behind. */
		shouldSkipSync: z.boolean().default(false)
	}),
	response: z.literal(true),
	route: BY_GUILD,
	once: true
});

/**
 * Lists a page of the guild's AI Auto Moderation cases for the moderation dashboard. It holds no
 * flagged content.
 */
export const rpcRequestCases = defineContract({
	topic: "dashboard.cases",
	request: GuildRequest.extend({ query: DashboardCaseQuery }),
	response: z.custom<DashboardCaseList>(),
	route: BY_GUILD
});

/**
 * Reads one of the guild's cases for the moderation dashboard, or null when the guild has no such
 * case. It holds no flagged content.
 */
export const rpcRequestCase = defineContract({
	topic: "dashboard.case",
	request: GuildRequest.extend({ caseId: RecordId }),
	response: z.custom<DashboardCaseDetail | null>(),
	route: BY_GUILD
});

/**
 * Reads the flagged text of one case that the viewer may see. The bot checks their age
 * confirmation and their access to each message's channel on every call.
 */
export const rpcRequestCaseContent = defineContract({
	topic: "dashboard.caseContent",
	request: GuildRequest.extend({ caseId: RecordId }),
	response: z.custom<DashboardCaseContent>(),
	route: BY_GUILD
});

/**
 * Reads one member report for the moderation dashboard, or null when the guild has no such report.
 * It holds nothing the reported messages or the reporter say.
 */
export const rpcRequestReport = defineContract({
	topic: "dashboard.report",
	request: GuildRequest.extend({ reportId: RecordId }),
	response: z.custom<DashboardReportDetail | null>(),
	route: BY_GUILD
});

/**
 * Reads one ban request for the moderation dashboard, or null when the guild has no such request.
 */
export const rpcRequestBanRequest = defineContract({
	topic: "dashboard.banRequest",
	request: GuildRequest.extend({ requestId: RecordId }),
	response: z.custom<DashboardBanRequestDetail | null>(),
	route: BY_GUILD
});

/**
 * Lists a page of the guild's audit log for the moderation dashboard.
 */
export const rpcRequestAuditLog = defineContract({
	topic: "dashboard.auditLog",
	request: GuildRequest.extend({
		filter: DashboardAuditFilter,
		page: z.number().int().min(1).max(100_000)
	}),
	response: z.custom<DashboardAuditLog>(),
	route: BY_GUILD
});

/**
 * Writes the guild's matching audit log entries as a CSV file, the newest first.
 */
export const rpcRequestAuditExport = defineContract({
	topic: "dashboard.auditExport",
	request: GuildRequest.extend({ filter: DashboardAuditFilter }),
	response: z.custom<DashboardAuditExport>(),
	route: BY_GUILD
});

/**
 * Lists a page of the guild's infraction evidence for the moderation dashboard, the newest first.
 */
export const rpcRequestEvidence = defineContract({
	topic: "dashboard.evidence",
	request: GuildRequest.extend({
		filter: DashboardEvidenceFilter,
		page: z.number().int().min(1).max(100_000)
	}),
	response: z.custom<DashboardEvidenceList>(),
	route: BY_GUILD
});

/**
 * Deletes infraction evidence. Only members allowed to manage evidence may.
 */
export const rpcRequestDeleteEvidence = defineContract({
	topic: "dashboard.deleteEvidence",
	request: GuildRequest.extend({ ids: z.array(RecordId).min(1).max(100) }),
	response: z.custom<DashboardEvidenceDeletion>(),
	route: BY_GUILD,
	once: true
});

/**
 * Reads the guild's Live page: its counts, busiest channels, scanning, and newest signals.
 */
export const rpcRequestLive = defineContract({
	topic: "dashboard.live",
	request: GuildRequest.extend({ query: DashboardLiveQuery }),
	response: z.custom<DashboardLive>(),
	route: BY_GUILD
});

/**
 * A plugin app's ID.
 */
const PluginAppIdSchema = z.string().regex(/^(?:own\.)?[a-z][a-z0-9_]{1,31}$/);

/**
 * A plugin key's ID.
 */
const PluginKeyIdSchema = z.string().regex(/^[a-z0-9]{8,32}$/);

/**
 * Reads the Plugins page: each app's kinds, keys, webhook, and when it was last heard from.
 */
export const rpcRequestPlugins = defineContract({
	topic: "dashboard.plugins",
	request: GuildRequest,
	response: z.custom<DashboardPlugins>(),
	route: BY_GUILD
});

/**
 * Makes a key for a connected app.
 */
export const rpcRequestPluginKeyCreate = defineContract({
	topic: "dashboard.pluginKeyCreate",
	request: GuildRequest.extend({
		appId: PluginAppIdSchema,
		name: z.string().trim().min(1).max(40),
		kinds: z.array(z.string().max(100)).max(30),
		requestsPerMinute: z.number().int().min(1).max(100_000).nullable()
	}),
	response: z.custom<DashboardPluginKeyReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Replaces a key, the old one working a while longer.
 */
export const rpcRequestPluginKeyRotate = defineContract({
	topic: "dashboard.pluginKeyRotate",
	request: GuildRequest.extend({
		keyId: PluginKeyIdSchema,
		overlapHours: z.number().int().min(0).max(720)
	}),
	response: z.custom<DashboardPluginKeyReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Revokes a key at once.
 */
export const rpcRequestPluginKeyRevoke = defineContract({
	topic: "dashboard.pluginKeyRevoke",
	request: GuildRequest.extend({ keyId: PluginKeyIdSchema }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Sets where a connected app's notices go, with a new signing secret.
 */
export const rpcRequestPluginWebhookSet = defineContract({
	topic: "dashboard.pluginWebhookSet",
	request: GuildRequest.extend({ appId: PluginAppIdSchema, url: z.string().min(1).max(500) }),
	response: z.custom<DashboardPluginWebhookReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Stops an app's notices.
 */
export const rpcRequestPluginWebhookRemove = defineContract({
	topic: "dashboard.pluginWebhookRemove",
	request: GuildRequest.extend({ appId: PluginAppIdSchema }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Reads a member's page and one of its sections, for a moderator.
 */
export const rpcRequestMember = defineContract({
	topic: "dashboard.member",
	request: GuildRequest.extend({ query: DashboardMemberQuery }),
	response: z.custom<DashboardMember>(),
	route: BY_GUILD
});

/**
 * Finds members by name, ID, or mention, for a moderator.
 */
export const rpcRequestMemberSearch = defineContract({
	topic: "dashboard.memberSearch",
	request: GuildRequest.extend({ search: DashboardMemberSearch }),
	response: z.custom<readonly DashboardPerson[]>(),
	route: BY_GUILD
});

/**
 * Reads the guild's Statistics page for a period.
 */
export const rpcRequestStatistics = defineContract({
	topic: "dashboard.statistics",
	request: GuildRequest.extend({ days: DashboardStatisticsDays }),
	response: z.custom<DashboardStatistics>(),
	route: BY_GUILD
});

/**
 * Reads the guild's moderation Overview: what waits, how scanning stands, and what Repaint did itself.
 */
export const rpcRequestOverview = defineContract({
	topic: "dashboard.overview",
	request: GuildRequest,
	response: z.custom<DashboardOverview>(),
	route: BY_GUILD
});

/**
 * A guild call about one of its member reports.
 */
const ReportRequest = GuildRequest.extend({ reportId: RecordId });

/**
 * Reads a waiting report's text for the viewer. The bot checks their age confirmation and their
 * access to each message's channel on every call.
 */
export const rpcRequestReportContent = defineContract({
	topic: "dashboard.reportContent",
	request: ReportRequest,
	response: z.custom<DashboardReportContent>(),
	route: BY_GUILD
});

/**
 * Resolves a member report, or disregards it, as the viewer.
 */
export const rpcRequestReviewReport = defineContract({
	topic: "dashboard.reviewReport",
	request: ReportRequest.extend({ action: z.enum(["resolve", "disregard"]) }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Deletes a reported message, or the one it replied to, as the viewer.
 */
export const rpcRequestDeleteReportedMessage = defineContract({
	topic: "dashboard.deleteReportedMessage",
	request: ReportRequest.extend({ which: z.enum(["original", "reference"]) }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Punishes a report's author as the viewer.
 */
export const rpcRequestPunishReportedMember = defineContract({
	topic: "dashboard.punishReportedMember",
	request: ReportRequest.extend({
		action: z.enum(DASHBOARD_CASE_PUNISHMENTS),
		reason: z.string().max(1_024).nullable(),
		duration: z.string().max(32).nullable()
	}),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Accepts a ban request, denies it, or disregards it, as the viewer.
 */
export const rpcRequestReviewBanRequest = defineContract({
	topic: "dashboard.reviewBanRequest",
	request: GuildRequest.extend({
		requestId: RecordId,
		action: z.enum(["accept", "deny", "disregard"]),
		reason: z.string().max(1_024).nullable()
	}),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * A guild call about one of its cases.
 */
const CaseRequest = GuildRequest.extend({ caseId: RecordId });

/**
 * Says what each thing the viewer can do to a case would do.
 */
export const rpcRequestReviewPlan = defineContract({
	topic: "dashboard.reviewPlan",
	request: CaseRequest,
	response: z.custom<DashboardReviewPlan>(),
	route: BY_GUILD
});

/**
 * Flags a member or one of their messages to a flow, which opens or joins a case that waits for
 * review.
 */
export const rpcRequestFlag = defineContract({
	topic: "dashboard.flag",
	request: GuildRequest.extend({
		flowId: z.string().max(32),
		/** A member's ID or mention, or a message's link. */
		target: z.string().max(200),
		reason: z.string().max(500).nullable()
	}),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Tests unsaved AI Auto Moderation settings over the server's stored signals. Nothing changes.
 */
export const rpcRequestTestFlows = defineContract({
	topic: "dashboard.testFlows",
	request: GuildRequest.extend({ detection: z.string().max(262_144) }),
	response: z.custom<DashboardFlowTest>(),
	route: BY_GUILD
});

/**
 * Removes one link between two accounts.
 */
export const rpcRequestRemoveAccountLink = defineContract({
	topic: "dashboard.removeAccountLink",
	request: GuildRequest.extend({ linkId: RecordId }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Removes every link one alt pattern made.
 */
export const rpcRequestRemovePatternLinks = defineContract({
	topic: "dashboard.removePatternLinks",
	request: GuildRequest.extend({ patternId: z.string().max(32) }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Runs an unsaved alt pattern over pasted text. Nothing is kept.
 */
export const rpcRequestTestAltPattern = defineContract({
	topic: "dashboard.testAltPattern",
	request: GuildRequest.extend({ pattern: z.string().max(1_024), text: z.string().max(8_000) }),
	response: z.custom<DashboardPatternTest>(),
	route: BY_GUILD
});

/**
 * Moves an open case to another flow. Nothing is done to the member, and the case it becomes
 * waits for review.
 */
export const rpcRequestMoveCase = defineContract({
	topic: "dashboard.moveCase",
	request: CaseRequest.extend({ flowId: z.string().max(32) }),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Confirms a case, or marks it a false positive. Confirming says what the viewer was told it would
 * be, and is refused when that has changed.
 */
export const rpcRequestReviewCase = defineContract({
	topic: "dashboard.reviewCase",
	request: CaseRequest.extend({
		verdict: z.enum(DASHBOARD_CASE_VERDICTS),
		expected: z.enum(["full", "deletions_only"]).optional()
	}),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Deletes a case's flagged messages.
 */
export const rpcRequestDeleteCaseMessages = defineContract({
	topic: "dashboard.deleteCaseMessages",
	request: CaseRequest,
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Punishes a case's member as the viewer.
 */
export const rpcRequestPunishCaseMember = defineContract({
	topic: "dashboard.punishCaseMember",
	request: CaseRequest.extend({
		action: z.enum(DASHBOARD_CASE_PUNISHMENTS),
		reason: z.string().max(1_024).nullable(),
		duration: z.string().max(32).nullable()
	}),
	response: z.custom<DashboardReviewReply>(),
	route: BY_GUILD,
	once: true
});

/**
 * Records the signed-in viewer's own confirmation of the wording version they were shown.
 */
export const rpcRequestConfirmAge = defineContract({
	topic: "dashboard.confirmAge",
	request: GuildRequest.extend({ version: z.number().int().min(1).max(1_000_000) }),
	response: z.custom<DashboardAgeConfirmation>(),
	route: BY_GUILD,
	once: true
});

/**
 * Reads whether the signed-in user has confirmed their age. It takes no server, and any worker can
 * answer.
 */
export const rpcRequestAgeConfirmation = defineContract({
	topic: "dashboard.ageConfirmation",
	request: AccountRequest,
	response: z.custom<DashboardAgeConfirmation>()
});

/**
 * Withdraws the signed-in user's own confirmation. It takes no server, so someone who no longer
 * moderates anywhere can still withdraw it.
 */
export const rpcRequestWithdrawAge = defineContract({
	topic: "dashboard.withdrawAge",
	request: AccountRequest,
	response: z.custom<DashboardAgeConfirmation>(),
	once: true
});

/**
 * Reads the saved configuration, its revision and the guild's plan.
 */
export const rpcRequestConfig = defineContract({
	topic: "dashboard.getConfig",
	request: GuildRequest,
	response: z.custom<
		ConfigDocument & {
			plan: DashboardPlan;
			hasOpenAI: boolean;
			hasAccountKey: boolean;
			readsStatuses: boolean;
			unreadStatuses?: number;
		}
	>(),
	route: BY_GUILD
});

/**
 * Saves a configuration if its revision is still current.
 */
export const rpcRequestSaveConfig = defineContract({
	topic: "dashboard.saveConfig",
	request: GuildRequest.extend({ config: z.unknown(), revision: Revision }),
	response: z.custom<ConfigDocument>(),
	route: BY_GUILD,
	once: true
});

/**
 * Reuses or creates the bot's webhook in a channel. The URL holds the webhook's token.
 */
export const rpcRequestCreateWebhook = defineContract({
	topic: "dashboard.createWebhook",
	request: GuildRequest.extend({
		channelId: Snowflake,

		/** Whether the channel must be age-restricted, as AI Auto Moderation's alert channel must. */
		ageRestricted: z.boolean().optional()
	}),
	response: z.object({ channel_id: z.string(), url: z.string() }),
	route: BY_GUILD,
	once: true
});

/**
 * Reads one page of the guild's error log.
 */
export const rpcRequestErrorLog = defineContract({
	topic: "dashboard.errorLog",
	request: GuildRequest.extend({
		/**
		 * The cursor of an older page; omit it for the newest entries.
		 */
		cursor: z
			.string()
			.max(256)
			.regex(/^[a-zA-Z0-9_-]+$/)
			.optional()
	}),
	response: z.custom<DashboardBotErrors>(),
	route: BY_GUILD
});

/**
 * Deletes entries from the guild's error log, such as errors that have been fixed.
 */
export const rpcRequestDeleteErrors = defineContract({
	topic: "dashboard.deleteErrors",
	request: GuildRequest.extend({
		/**
		 * The entries to delete, or null to delete every entry.
		 */
		ids: z
			.array(z.string().regex(/^[a-f0-9]{32}$/))
			.min(1)
			.max(100)
			.nullable()
	}),
	response: z.object({ deleted: z.number().int() }),
	route: BY_GUILD,
	once: true
});

/**
 * Lists the guild's Discord automod rules.
 */
export const rpcRequestNativeAutoModRules = defineContract({
	topic: "dashboard.nativeAutomodRules",
	request: GuildRequest,
	response: z.custom<NativeAutomodRuleSummary[]>(),
	route: BY_GUILD
});

/**
 * Reads a custom command's newest runs.
 */
export const rpcRequestCustomCommandRuns = defineContract({
	topic: "dashboard.customCommandRuns",
	request: GuildRequest.extend({ commandName: z.string().regex(/^[a-z0-9-]{1,32}$/) }),
	response: z.custom<DashboardCustomCommandRun[]>(),
	route: BY_GUILD
});

/**
 * Shows what a key grants, or null when it can't be redeemed.
 */
export const rpcRequestKeyPreview = defineContract({
	topic: "dashboard.previewKey",
	request: GuildRequest.extend({ code: KeyCode }),
	response: z.custom<DashboardKeyPreview | null>(),
	route: BY_GUILD
});

/**
 * Redeems a key for the guild, or returns null when it can't be redeemed.
 */
export const rpcRequestRedeemKey = defineContract({
	topic: "dashboard.redeemKey",
	request: GuildRequest.extend({ code: KeyCode }),
	response: z.custom<DashboardRedemption | null>(),
	route: BY_GUILD,
	once: true
});
