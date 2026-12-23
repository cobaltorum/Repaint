import { defineEndpoint } from "./Endpoint.js";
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
 * Asks every worker which of the given guilds it has.
 */
export const guildsEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds",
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
export const guildStateEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/state",
	request: GuildRequest,
	response: z.custom<GuildState>()
});

/**
 * Checks whether the user may edit the guild's settings, open its moderation dashboard, and change
 * its access grants.
 */
export const guildAccessEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/access",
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
	})
});

/**
 * Reads whether the signed-in user may use developer mode and has it on, or turns it on or off.
 * It takes no server, and any worker can answer.
 */
export const developerModeEndpoint = defineEndpoint({
	method: "POST",
	path: "/account/developer-mode",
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
 * gets none.
 */
export const developerGuildsEndpoint = defineEndpoint({
	method: "GET",
	path: "/account/developer-guilds",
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
export const savedPermissionsEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/saved-permissions",
	request: GuildRequest,
	response: z.array(
		z.object({
			id: Snowflake,
			name: z.string(),
			permissions: z.array(
				z.object({ id: Snowflake, type: z.number().int(), permission: z.boolean() })
			)
		})
	)
});

/**
 * Unlocks a server once Discord shows every saved permission is set, or right away to start without
 * them.
 */
export const unlockServerEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/unlock-server",
	request: GuildRequest.extend({
		/** Whether to leave the saved permissions behind. */
		shouldSkipSync: z.boolean().default(false)
	}),
	response: z.literal(true)
});

/**
 * Lists a page of the guild's AI Auto Moderation cases for the moderation dashboard. It holds no
 * flagged content.
 */
export const casesEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/cases",
	request: GuildRequest.extend({ query: DashboardCaseQuery }),
	response: z.custom<DashboardCaseList>()
});

/**
 * Reads one of the guild's cases for the moderation dashboard, or null when the guild has no such
 * case. It holds no flagged content.
 */
export const caseEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/case",
	request: GuildRequest.extend({ caseId: RecordId }),
	response: z.custom<DashboardCaseDetail | null>()
});

/**
 * Reads the flagged text of one case that the viewer may see. The bot checks their age
 * confirmation and their access to each message's channel on every call.
 */
export const caseContentEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/case-content",
	request: GuildRequest.extend({ caseId: RecordId }),
	response: z.custom<DashboardCaseContent>()
});

/**
 * Reads one member report for the moderation dashboard, or null when the guild has no such report.
 * It holds nothing the reported messages or the reporter say.
 */
export const reportEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/report",
	request: GuildRequest.extend({ reportId: RecordId }),
	response: z.custom<DashboardReportDetail | null>()
});

/**
 * Reads one ban request for the moderation dashboard, or null when the guild has no such request.
 */
export const banRequestEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/ban-request",
	request: GuildRequest.extend({ requestId: RecordId }),
	response: z.custom<DashboardBanRequestDetail | null>()
});

/**
 * Lists a page of the guild's audit log for the moderation dashboard.
 */
export const auditLogEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/audit-log",
	request: GuildRequest.extend({
		filter: DashboardAuditFilter,
		page: z.number().int().min(1).max(100_000)
	}),
	response: z.custom<DashboardAuditLog>()
});

/**
 * Writes the guild's matching audit log entries as a CSV file, the newest first.
 */
export const auditExportEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/audit-export",
	request: GuildRequest.extend({ filter: DashboardAuditFilter }),
	response: z.custom<DashboardAuditExport>()
});

/**
 * Lists a page of the guild's infraction evidence for the moderation dashboard, the newest first.
 */
export const evidenceEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/evidence",
	request: GuildRequest.extend({
		filter: DashboardEvidenceFilter,
		page: z.number().int().min(1).max(100_000)
	}),
	response: z.custom<DashboardEvidenceList>()
});

/**
 * Deletes infraction evidence. Only members allowed to manage evidence may.
 */
export const deleteEvidenceEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/delete-evidence",
	request: GuildRequest.extend({ ids: z.array(RecordId).min(1).max(100) }),
	response: z.custom<DashboardEvidenceDeletion>()
});

/**
 * Reads the guild's Live page: its counts, busiest channels, scanning, and newest signals.
 */
export const liveEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/live",
	request: GuildRequest.extend({ query: DashboardLiveQuery }),
	response: z.custom<DashboardLive>()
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
export const pluginsEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/plugins",
	request: GuildRequest,
	response: z.custom<DashboardPlugins>()
});

/**
 * Makes a key for a connected app.
 */
export const pluginKeyCreateEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/plugin-key-create",
	request: GuildRequest.extend({
		appId: PluginAppIdSchema,
		name: z.string().trim().min(1).max(40),
		kinds: z.array(z.string().max(100)).max(30),
		requestsPerMinute: z.number().int().min(1).max(100_000).nullable()
	}),
	response: z.custom<DashboardPluginKeyReply>()
});

/**
 * Replaces a key, the old one working a while longer.
 */
export const pluginKeyRotateEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/plugin-key-rotate",
	request: GuildRequest.extend({
		keyId: PluginKeyIdSchema,
		overlapHours: z.number().int().min(0).max(720)
	}),
	response: z.custom<DashboardPluginKeyReply>()
});

/**
 * Revokes a key at once.
 */
export const pluginKeyRevokeEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/plugin-key-revoke",
	request: GuildRequest.extend({ keyId: PluginKeyIdSchema }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Sets where a connected app's notices go, with a new signing secret.
 */
export const pluginWebhookSetEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/plugin-webhook-set",
	request: GuildRequest.extend({ appId: PluginAppIdSchema, url: z.string().min(1).max(500) }),
	response: z.custom<DashboardPluginWebhookReply>()
});

/**
 * Stops an app's notices.
 */
export const pluginWebhookRemoveEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/plugin-webhook-remove",
	request: GuildRequest.extend({ appId: PluginAppIdSchema }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Reads a member's page and one of its sections, for a moderator.
 */
export const memberEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/member",
	request: GuildRequest.extend({ query: DashboardMemberQuery }),
	response: z.custom<DashboardMember>()
});

/**
 * Finds members by name, ID, or mention, for a moderator.
 */
export const memberSearchEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/member-search",
	request: GuildRequest.extend({ search: DashboardMemberSearch }),
	response: z.custom<readonly DashboardPerson[]>()
});

/**
 * Reads the guild's Statistics page for a period.
 */
export const statisticsEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/statistics",
	request: GuildRequest.extend({ days: DashboardStatisticsDays }),
	response: z.custom<DashboardStatistics>()
});

/**
 * Reads the guild's moderation Overview: what waits, how scanning stands, and what Repaint did itself.
 */
export const overviewEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/overview",
	request: GuildRequest,
	response: z.custom<DashboardOverview>()
});

/**
 * A guild call about one of its member reports.
 */
const ReportRequest = GuildRequest.extend({ reportId: RecordId });

/**
 * Reads a waiting report's text for the viewer. The bot checks their age confirmation and their
 * access to each message's channel on every call.
 */
export const reportContentEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/report-content",
	request: ReportRequest,
	response: z.custom<DashboardReportContent>()
});

/**
 * Resolves a member report, or disregards it, as the viewer.
 */
export const reviewReportEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/review-report",
	request: ReportRequest.extend({ action: z.enum(["resolve", "disregard"]) }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Deletes a reported message, or the one it replied to, as the viewer.
 */
export const deleteReportedMessageEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/delete-reported-message",
	request: ReportRequest.extend({ which: z.enum(["original", "reference"]) }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Punishes a report's author as the viewer.
 */
export const punishReportedMemberEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/punish-reported-member",
	request: ReportRequest.extend({
		action: z.enum(DASHBOARD_CASE_PUNISHMENTS),
		reason: z.string().max(1_024).nullable(),
		duration: z.string().max(32).nullable()
	}),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Accepts a ban request, denies it, or disregards it, as the viewer.
 */
export const reviewBanRequestEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/review-ban-request",
	request: GuildRequest.extend({
		requestId: RecordId,
		action: z.enum(["accept", "deny", "disregard"]),
		reason: z.string().max(1_024).nullable()
	}),
	response: z.custom<DashboardReviewReply>()
});

/**
 * A guild call about one of its cases.
 */
const CaseRequest = GuildRequest.extend({ caseId: RecordId });

/**
 * Says what each thing the viewer can do to a case would do.
 */
export const reviewPlanEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/review-plan",
	request: CaseRequest,
	response: z.custom<DashboardReviewPlan>()
});

/**
 * Flags a member or one of their messages to a flow, which opens or joins a case that waits for
 * review.
 */
export const flagEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/flag",
	request: GuildRequest.extend({
		flowId: z.string().max(32),
		/** A member's ID or mention, or a message's link. */
		target: z.string().max(200),
		reason: z.string().max(500).nullable()
	}),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Tests unsaved AI Auto Moderation settings over the server's stored signals. Nothing changes.
 */
export const testFlowsEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/test-flows",
	request: GuildRequest.extend({ detection: z.string().max(262_144) }),
	response: z.custom<DashboardFlowTest>()
});

/**
 * Removes one link between two accounts.
 */
export const removeAccountLinkEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/remove-account-link",
	request: GuildRequest.extend({ linkId: RecordId }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Removes every link one alt pattern made.
 */
export const removePatternLinksEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/remove-pattern-links",
	request: GuildRequest.extend({ patternId: z.string().max(32) }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Runs an unsaved alt pattern over pasted text. Nothing is kept.
 */
export const testAltPatternEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/test-alt-pattern",
	request: GuildRequest.extend({ pattern: z.string().max(1_024), text: z.string().max(8_000) }),
	response: z.custom<DashboardPatternTest>()
});

/**
 * Moves an open case to another flow. Nothing is done to the member, and the case it becomes
 * waits for review.
 */
export const moveCaseEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/move-case",
	request: CaseRequest.extend({ flowId: z.string().max(32) }),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Confirms a case, or marks it a false positive. Confirming says what the viewer was told it would
 * be, and is refused when that has changed.
 */
export const reviewCaseEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/review-case",
	request: CaseRequest.extend({
		verdict: z.enum(DASHBOARD_CASE_VERDICTS),
		expected: z.enum(["full", "deletions_only"]).optional()
	}),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Deletes a case's flagged messages.
 */
export const deleteCaseMessagesEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/delete-case-messages",
	request: CaseRequest,
	response: z.custom<DashboardReviewReply>()
});

/**
 * Punishes a case's member as the viewer.
 */
export const punishCaseMemberEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/punish-case-member",
	request: CaseRequest.extend({
		action: z.enum(DASHBOARD_CASE_PUNISHMENTS),
		reason: z.string().max(1_024).nullable(),
		duration: z.string().max(32).nullable()
	}),
	response: z.custom<DashboardReviewReply>()
});

/**
 * Records the signed-in viewer's own confirmation of the wording version they were shown.
 */
export const confirmAgeEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/confirm-age",
	request: GuildRequest.extend({ version: z.number().int().min(1).max(1_000_000) }),
	response: z.custom<DashboardAgeConfirmation>()
});

/**
 * Reads whether the signed-in user has confirmed their age. It takes no server, and any worker can
 * answer.
 */
export const ageConfirmationEndpoint = defineEndpoint({
	method: "GET",
	path: "/account/age-confirmation",
	request: AccountRequest,
	response: z.custom<DashboardAgeConfirmation>()
});

/**
 * Withdraws the signed-in user's own confirmation. It takes no server, so someone who no longer
 * moderates anywhere can still withdraw it.
 */
export const withdrawAgeEndpoint = defineEndpoint({
	method: "POST",
	path: "/account/withdraw-age",
	request: AccountRequest,
	response: z.custom<DashboardAgeConfirmation>()
});

/**
 * Reads the saved configuration, its revision and the guild's plan.
 */
export const configEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/config",
	request: GuildRequest,
	response: z.custom<
		ConfigDocument & {
			plan: DashboardPlan;
			hasOpenAI: boolean;
			hasAccountKey: boolean;
			readsStatuses: boolean;
			unreadStatuses?: number;
		}
	>()
});

/**
 * Saves a configuration if its revision is still current.
 */
export const saveConfigEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/save-config",
	request: GuildRequest.extend({ config: z.unknown(), revision: Revision }),
	response: z.custom<ConfigDocument>()
});

/**
 * Reuses or creates the bot's webhook in a channel. The URL holds the webhook's token.
 */
export const createWebhookEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/create-webhook",
	request: GuildRequest.extend({
		channelId: Snowflake,

		/** Whether the channel must be age-restricted, as AI Auto Moderation's alert channel must. */
		ageRestricted: z.boolean().optional()
	}),
	response: z.object({ channel_id: z.string(), url: z.string() })
});

/**
 * Reads one page of the guild's error log.
 */
export const errorLogEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/error-log",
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
	response: z.custom<DashboardBotErrors>()
});

/**
 * Deletes entries from the guild's error log, such as errors that have been fixed.
 */
export const deleteErrorsEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/delete-errors",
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
	response: z.object({ deleted: z.number().int() })
});

/**
 * Lists the guild's Discord automod rules.
 */
export const nativeAutoModRulesEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/native-automod-rules",
	request: GuildRequest,
	response: z.custom<NativeAutomodRuleSummary[]>()
});

/**
 * Reads a custom command's newest runs.
 */
export const customCommandRunsEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/custom-command-runs",
	request: GuildRequest.extend({ commandName: z.string().regex(/^[a-z0-9-]{1,32}$/) }),
	response: z.custom<DashboardCustomCommandRun[]>()
});

/**
 * Shows what a key grants, or null when it can't be redeemed.
 */
export const keyPreviewEndpoint = defineEndpoint({
	method: "GET",
	path: "/guilds/:guildId/preview-key",
	request: GuildRequest.extend({ code: KeyCode }),
	response: z.custom<DashboardKeyPreview | null>()
});

/**
 * Redeems a key for the guild, or returns null when it can't be redeemed.
 */
export const redeemKeyEndpoint = defineEndpoint({
	method: "POST",
	path: "/guilds/:guildId/redeem-key",
	request: GuildRequest.extend({ code: KeyCode }),
	response: z.custom<DashboardRedemption | null>()
});
