import {
	GuildRequest,
	rpcRequestAgeConfirmation,
	rpcRequestAuditExport,
	rpcRequestFlag,
	rpcRequestLive,
	rpcRequestStatistics,
	rpcRequestMember,
	rpcRequestMemberSearch,
	rpcRequestPlugins,
	rpcRequestPluginKeyCreate,
	rpcRequestPluginKeyRotate,
	rpcRequestPluginKeyRevoke,
	rpcRequestPluginWebhookSet,
	rpcRequestPluginWebhookRemove,
	rpcRequestMoveCase,
	rpcRequestRemoveAccountLink,
	rpcRequestRemovePatternLinks,
	rpcRequestTestAltPattern,
	rpcRequestOverview,
	rpcRequestAuditLog,
	rpcRequestDeleteEvidence,
	rpcRequestDeveloperGuilds,
	rpcRequestDeveloperMode,
	rpcRequestEvidence,
	rpcRequestBanRequest,
	rpcRequestCase,
	rpcRequestCaseContent,
	rpcRequestCases,
	rpcRequestConfirmAge,
	rpcRequestDeleteCaseMessages,
	rpcRequestDeleteReportedMessage,
	rpcRequestPunishCaseMember,
	rpcRequestPunishReportedMember,
	rpcRequestReviewCase,
	rpcRequestReviewPlan,
	rpcRequestReviewReport,
	rpcRequestConfig,
	rpcRequestCreateWebhook,
	rpcRequestCustomCommandRuns,
	rpcRequestDeleteErrors,
	rpcRequestErrorLog,
	rpcRequestGuildAccess,
	rpcRequestGuildState,
	rpcRequestGuilds,
	rpcRequestKeyPreview,
	rpcRequestNativeAutoModRules,
	rpcRequestRedeemKey,
	rpcRequestReport,
	rpcRequestReportContent,
	rpcRequestReviewBanRequest,
	rpcRequestSaveConfig,
	rpcRequestSavedPermissions,
	rpcRequestTestFlows,
	rpcRequestUnlockServer,
	rpcRequestWithdrawAge
} from "@repaint/dashboard-contracts";
import { Contract, Microservice, RequestOutput, ResponseInput, RpcError } from "@repaint/rpc";
import { ZodType } from "zod";
import { DashboardAccess, resolveDashboardAccess } from "@repaint/config";
import { DashboardAccessRequest, DashboardContext, DashboardError } from "@lib/Dashboard.js";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { getGuilds, getGuildAccess, getGuildState } from "./lib/Dashboard.js";
import { deleteEvidence, getEvidence } from "@lib/infractions/EvidenceViews.js";
import {
	removeAccountLink,
	removePatternLinks,
	testAltPattern,
	confirmAge,
	getAgeConfirmation,
	getCaseContent,
	withdrawAge,
	flag,
	testFlows,
	getCaseDetail,
	getCases,
	deleteCaseMessages,
	getReviewPlan,
	moveCase,
	punishCaseMemberFromDashboard,
	reviewCase
} from "./lib/detection/managers/Dashboard.js";
import { exportAuditLog, getAuditLog } from "./lib/AuditViews.js";
import { getLive, getOverview } from "./lib/live/Live.js";
import { getStatistics } from "./lib/Statistics.js";
import { getMember, searchMembers } from "./lib/Members.js";
import {
	createPluginKey,
	getPlugins,
	removePluginWebhook,
	revokePluginKey,
	rotatePluginKey,
	setPluginWebhook
} from "./lib/plugins/Plugins.js";
import {
	deleteReportedMessage,
	getBanRequest,
	getReport,
	getReportContent,
	punishReportedMember,
	reviewBanRequest,
	reviewReport
} from "./lib/Queue.js";
import { getConfig, saveConfig, createWebhook, previewKey, redeemKey } from "./lib/Settings.js";
import { getCustomCommandRuns } from "./lib/custom-commands/Runs.js";
import { deleteErrors, getErrorLog } from "./lib/BotErrors.js";
import { getNativeAutoModRules } from "./lib/Automod.js";
import { MigrationLock, getSavedPermissions, unlockServer } from "@lib/MigrationLock.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { getDeveloperGuilds, isDeveloperModeOn, setDeveloperMode } from "@lib/DeveloperMode.js";

/**
 * The message sent for failures that aren't the user's to fix.
 */
const UNEXPECTED_FAILURE =
	"The bot could not complete this request. Check its permissions and selected channel.";

/**
 * A contract whose request names a guild and the signed-in user.
 */
type GuildContract = Contract & { readonly request: ZodType<GuildRequest> };

/**
 * The access a guild call needs: `settings` for the server's settings and anything that names its
 * private channels, or `moderation` for the moderation dashboard, which everyone with settings
 * access may open too.
 */
type AccessLevel = "settings" | "moderation";

/**
 * How a guild call's access is checked.
 */
interface AccessOptions<Request> {
	/**
	 * The access the call needs. Every call says, so none is opened to moderators by accident.
	 */
	level: AccessLevel;

	/**
	 * Whether to check Discord again instead of using cached membership.
	 */
	fresh?(request: Request): boolean;

	/**
	 * Whether to skip users who couldn't have an explicit grant.
	 */
	grantsOnly?(request: Request): boolean;

	/**
	 * Runs the handler even when access is denied, so it can report the denial.
	 */
	shouldAllowDenied?: boolean;

	/**
	 * Answers while the server waits for its v1 command permissions too.
	 */
	shouldAllowLocked?: boolean;
}

/**
 * Registers every dashboard call on the service. Add a call here after writing its contract in
 * `@repaint/dashboard-contracts` and its handler in this folder.
 *
 * @param service The dashboard service.
 */
export function registerRpcHandlers(service: Microservice): void {
	/**
	 * Registers a guild call. Its handler runs only after the guild is found on this worker and
	 * the user's access is checked.
	 */
	function guild<C extends GuildContract>(
		contract: C,
		handler: (
			context: DashboardContext,
			request: RequestOutput<C>
		) => ResponseInput<C> | Promise<ResponseInput<C>>,
		access: AccessOptions<RequestOutput<C>>
	): void {
		service.handler(contract, async ({ request, deadline }) => {
			try {
				return await handler(await authorize(request, deadline, access), request);
			} catch (error) {
				if (error instanceof RpcError) throw error;
				captureError(error, "Process a dashboard request.", {
					guildId: request.guildId
				});
				throw new RpcError("INTERNAL", UNEXPECTED_FAILURE);
			}
		});
	}

	service.handler(rpcRequestGuilds, ({ request }) => getGuilds(request));
	service.handler(rpcRequestDeveloperMode, ({ request }) => setDeveloperMode(request));
	service.handler(rpcRequestDeveloperGuilds, ({ request }) => getDeveloperGuilds(request));
	// A viewer's own age confirmation takes no server, so it can be read and withdrawn anywhere.
	service.handler(rpcRequestAgeConfirmation, ({ request }) => getAgeConfirmation(request.actor));
	service.handler(rpcRequestWithdrawAge, ({ request }) => withdrawAge(request.actor));

	const settings = { level: "settings" } as const;
	const moderation = { level: "moderation" } as const;

	guild(rpcRequestCases, getCases, moderation);
	guild(rpcRequestCase, getCaseDetail, moderation);
	guild(rpcRequestReport, getReport, moderation);
	guild(rpcRequestBanRequest, getBanRequest, moderation);
	guild(rpcRequestReportContent, getReportContent, moderation);
	// Reports and ban requests keep their own reviewer roles: each call checks them.
	guild(rpcRequestReviewReport, reviewReport, { level: "moderation", fresh: () => true });
	guild(rpcRequestDeleteReportedMessage, deleteReportedMessage, {
		level: "moderation",
		fresh: () => true
	});
	guild(rpcRequestPunishReportedMember, punishReportedMember, {
		level: "moderation",
		fresh: () => true
	});
	guild(rpcRequestReviewBanRequest, reviewBanRequest, {
		level: "moderation",
		fresh: () => true
	});
	guild(rpcRequestCaseContent, getCaseContent, moderation);
	guild(rpcRequestAuditLog, getAuditLog, moderation);
	guild(rpcRequestAuditExport, exportAuditLog, moderation);
	guild(rpcRequestEvidence, getEvidence, moderation);
	// Deleting evidence takes the evidence manager roles, which the handler checks with Discord.
	guild(rpcRequestDeleteEvidence, deleteEvidence, { level: "moderation", fresh: () => true });
	guild(rpcRequestLive, getLive, moderation);
	guild(rpcRequestStatistics, getStatistics, moderation);
	guild(rpcRequestMember, getMember, moderation);
	guild(rpcRequestMemberSearch, searchMembers, moderation);
	guild(rpcRequestPlugins, getPlugins, settings);
	// A key lets an app set flows going, so it takes the editor's access as it is now.
	guild(rpcRequestPluginKeyCreate, createPluginKey, { level: "settings", fresh: () => true });
	guild(rpcRequestPluginKeyRotate, rotatePluginKey, { level: "settings", fresh: () => true });
	guild(rpcRequestPluginKeyRevoke, revokePluginKey, { level: "settings", fresh: () => true });
	guild(rpcRequestPluginWebhookSet, setPluginWebhook, { level: "settings", fresh: () => true });
	guild(rpcRequestPluginWebhookRemove, removePluginWebhook, {
		level: "settings",
		fresh: () => true
	});
	guild(rpcRequestOverview, getOverview, moderation);
	guild(rpcRequestConfirmAge, confirmAge, { level: "moderation", fresh: () => true });
	// Opening the moderation dashboard doesn't make anyone a reviewer: each call checks that too.
	guild(rpcRequestReviewPlan, getReviewPlan, moderation);
	guild(rpcRequestReviewCase, reviewCase, { level: "moderation", fresh: () => true });
	guild(rpcRequestMoveCase, moveCase, { level: "moderation", fresh: () => true });
	guild(rpcRequestFlag, flag, { level: "moderation", fresh: () => true });
	guild(rpcRequestRemoveAccountLink, removeAccountLink, {
		level: "moderation",
		fresh: () => true
	});
	guild(rpcRequestDeleteCaseMessages, deleteCaseMessages, {
		level: "moderation",
		fresh: () => true
	});
	guild(rpcRequestPunishCaseMember, punishCaseMemberFromDashboard, {
		level: "moderation",
		fresh: () => true
	});

	// The server's channels and roles count as settings, since they name private channels.
	guild(rpcRequestGuildState, getGuildState, { level: "settings", shouldAllowLocked: true });
	guild(rpcRequestGuildAccess, getGuildAccess, {
		level: "settings",
		fresh: request => request.fresh === true,
		grantsOnly: request => request.grantsOnly === true,
		shouldAllowDenied: true,
		shouldAllowLocked: true
	});
	guild(rpcRequestConfig, getConfig, { level: "settings", shouldAllowLocked: true });
	guild(rpcRequestSavedPermissions, getSavedPermissions, {
		level: "settings",
		fresh: () => true,
		shouldAllowLocked: true
	});
	guild(rpcRequestUnlockServer, unlockServer, {
		level: "settings",
		fresh: () => true,
		shouldAllowLocked: true
	});
	guild(rpcRequestSaveConfig, saveConfig, settings);
	guild(rpcRequestTestFlows, testFlows, settings);
	guild(rpcRequestRemovePatternLinks, removePatternLinks, settings);
	guild(rpcRequestTestAltPattern, testAltPattern, settings);
	guild(rpcRequestCreateWebhook, createWebhook, { level: "settings", fresh: () => true });
	guild(rpcRequestErrorLog, getErrorLog, settings);
	guild(rpcRequestDeleteErrors, deleteErrors, { level: "settings", fresh: () => true });
	guild(rpcRequestNativeAutoModRules, getNativeAutoModRules, settings);
	guild(rpcRequestCustomCommandRuns, getCustomCommandRuns, settings);
	guild(rpcRequestKeyPreview, previewKey, settings);
	guild(rpcRequestRedeemKey, redeemKey, settings);
}

/**
 * Finds the guild on this worker, loads its configuration and checks the user's access.
 *
 * @param request The guild and user.
 * @param deadline When the caller stops waiting.
 * @param access How access is checked.
 * @returns The context guild handlers receive.
 * @throws DashboardError when the guild is missing or unavailable, access is denied, or the call
 * expired.
 */
async function authorize<Request extends GuildRequest>(
	request: Request,
	deadline: number,
	access: AccessOptions<Request>
): Promise<DashboardContext> {
	const guild = client.state.guilds.peek(request.guildId);

	if (!guild) throw new DashboardError("The bot isn't in this server.");
	if (guild.unavailable) throw new DashboardError("This server is temporarily unavailable.");

	// Every config write sends config_updated, which reloads the cached copy.
	const config = await ConfigManager.getGuildConfig(guild.id);
	const result = await checkDashboardAccess({
		guild,
		userId: request.actor,
		config: config.data.dashboard,
		fresh: access.fresh?.(request) ?? false,
		grantsOnly: access.grantsOnly?.(request) ?? false
	});

	const isAllowed = access.level === "settings" ? result.allowed : result.canModerate;

	if (!access.shouldAllowDenied && !isAllowed)
		throw new DashboardError(
			access.level === "settings"
				? "You do not have access to this server's settings."
				: "You do not have access to this server's moderation dashboard."
		);
	if (!access.shouldAllowLocked && MigrationLock.isLocked(guild.id))
		throw new DashboardError(
			"This server is locked. Sync its command permissions from v1 on the Commands page to unlock it."
		);
	if (deadline <= Date.now())
		throw new DashboardError("This dashboard request expired. Reload before retrying.");

	return { guild, actor: request.actor, config, access: result, expiresAt: deadline };
}

/**
 * Checks whether a user may use a guild's dashboard and change its access grants. Developer mode
 * opens every guild's settings, but leaves the moderation dashboard to those the server lets in.
 *
 * @param data The guild, the user, the saved grants and whether to ask Discord again.
 * @returns The user's access.
 */
export async function checkDashboardAccess(data: DashboardAccessRequest): Promise<DashboardAccess> {
	const [access, isDeveloper] = await Promise.all([
		checkGuildAccess(data),
		isDeveloperModeOn(data.userId)
	]);

	return isDeveloper
		? { ...access, allowed: true, canManageAccess: true, isDeveloper: true }
		: access;
}

/**
 * Works out the access a guild itself gives a user, from their membership, their roles'
 * permissions and the saved grants.
 *
 * @param data The guild, the user, the saved grants and whether to ask Discord again.
 * @returns The user's access.
 */
async function checkGuildAccess(data: DashboardAccessRequest): Promise<DashboardAccess> {
	const { guild, userId, config } = data;

	const denied = { allowed: false, canModerate: false, canManageAccess: false };
	const isGranted =
		config.users.includes(userId) ||
		config.moderation_users.includes(userId) ||
		config.roles.length > 0 ||
		config.moderation_roles.length > 0;

	if (data.grantsOnly && !isGranted) return denied;
	if (guild.ownerId === userId)
		return { allowed: true, canModerate: true, canManageAccess: true };

	// The member cache is kept current by gateway events; `fresh` asks Discord before mutations.
	const member = await client
		.fetchGuildMember(guild.id, userId, { force: data.fresh })
		.catch(error => {
			if (isDiscordNotFoundError(error)) return null;
			throw error;
		});

	if (!member) return denied;

	let roles = client.state.getGuildRoles(guild.id);
	const required = [guild.id, ...member.roles];

	if (data.fresh || required.some(id => !roles.some(role => role.id === id)))
		roles = [...(await client.fetchGuildRoles(guild.id)).values()];

	let permissions = 0n;
	for (const role of roles)
		if (required.includes(role.id)) permissions |= role.permissions.bitField;

	return resolveDashboardAccess({
		ownerId: guild.ownerId ?? "",
		userId,
		roles: required.filter(id => roles.some(role => role.id === id)),
		permissions,
		config
	});
}
