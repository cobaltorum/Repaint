import {
	GuildRequest,
	ageConfirmationEndpoint,
	auditExportEndpoint,
	flagEndpoint,
	liveEndpoint,
	statisticsEndpoint,
	memberEndpoint,
	memberSearchEndpoint,
	pluginsEndpoint,
	pluginKeyCreateEndpoint,
	pluginKeyRotateEndpoint,
	pluginKeyRevokeEndpoint,
	pluginWebhookSetEndpoint,
	pluginWebhookRemoveEndpoint,
	moveCaseEndpoint,
	removeAccountLinkEndpoint,
	removePatternLinksEndpoint,
	testAltPatternEndpoint,
	overviewEndpoint,
	auditLogEndpoint,
	deleteEvidenceEndpoint,
	developerGuildsEndpoint,
	developerModeEndpoint,
	evidenceEndpoint,
	banRequestEndpoint,
	caseEndpoint,
	caseContentEndpoint,
	casesEndpoint,
	confirmAgeEndpoint,
	deleteCaseMessagesEndpoint,
	deleteReportedMessageEndpoint,
	punishCaseMemberEndpoint,
	punishReportedMemberEndpoint,
	reviewCaseEndpoint,
	reviewPlanEndpoint,
	reviewReportEndpoint,
	configEndpoint,
	createWebhookEndpoint,
	customCommandRunsEndpoint,
	deleteErrorsEndpoint,
	errorLogEndpoint,
	guildAccessEndpoint,
	guildStateEndpoint,
	guildsEndpoint,
	keyPreviewEndpoint,
	nativeAutoModRulesEndpoint,
	redeemKeyEndpoint,
	reportEndpoint,
	reportContentEndpoint,
	reviewBanRequestEndpoint,
	saveConfigEndpoint,
	savedPermissionsEndpoint,
	testFlowsEndpoint,
	unlockServerEndpoint,
	withdrawAgeEndpoint,
	DEADLINE_HEADER,
	Endpoint,
	EndpointFailure,
	RequestOutput,
	ResponseInput,
	USER_HEADER
} from "@repaint/dashboard-contracts";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { RpcError } from "@repaint/rpc";
import { ZodType } from "zod";
import { DashboardAccess, resolveDashboardAccess } from "@repaint/config";
import { DashboardAccessRequest, DashboardContext, DashboardError } from "@lib/Dashboard.js";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { client, log, shardIds } from "@root/Runtime.js";
import { env } from "@root/Env.js";
import { DashboardWorkers } from "@root/Workers.js";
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
 * An endpoint whose request names a guild and the signed-in user.
 */
type GuildEndpoint = Endpoint & { readonly request: ZodType<GuildRequest> };

/**
 * Runs one endpoint's handler on this worker.
 */
type LocalHandler = (request: never, deadline: number) => unknown;

/**
 * The handlers this worker runs, by endpoint key.
 */
const handlers = new Map<string, { endpoint: Endpoint; run: LocalHandler }>();

/**
 * The largest request body read, in bytes.
 */
const MaximumBodyBytes = 512 * 1024;

/**
 * How long the dashboard waits when it doesn't say, and the longest it may ask for.
 */
const DefaultDeadline = 10_000;
const MaximumDeadline = 60_000;

/**
 * Endpoints every worker answers for its own guilds, whose answers are joined.
 */
const GATHERED = new Set<Endpoint>([guildsEndpoint, developerGuildsEndpoint]);

/**
 * Names an endpoint, the same way in every process.
 *
 * @param endpoint The endpoint.
 * @returns Its method and path.
 */
export function endpointKey(endpoint: Endpoint): string {
	return `${endpoint.method} ${endpoint.path}`;
}

/**
 * Runs an endpoint's handler on this worker.
 *
 * @param key The endpoint's key.
 * @param request The parsed request.
 * @param deadline When the dashboard stops waiting.
 * @returns The handler's response.
 */
export async function runLocally(
	key: string,
	request: unknown,
	deadline: number
): Promise<unknown> {
	const handler = handlers.get(key);

	if (!handler) throw new RpcError("NOT_FOUND", "This worker doesn't answer that endpoint.");

	return handler.run(request as never, deadline);
}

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
 * Registers every dashboard endpoint's handler on this worker. Add an endpoint here after
 * defining it in `@repaint/dashboard-contracts` and writing its handler.
 */
export function registerDashboardHandlers(): void {
	/**
	 * Registers an endpoint that takes no server.
	 */
	function account<E extends Endpoint>(
		endpoint: E,
		handler: (request: RequestOutput<E>) => ResponseInput<E> | Promise<ResponseInput<E>>
	): void {
		handlers.set(endpointKey(endpoint), {
			endpoint,
			run: (request: RequestOutput<E>) => handler(request)
		});
	}

	/**
	 * Registers a guild endpoint. Its handler runs only after the guild is found on this worker
	 * and the user's access is checked.
	 */
	function guild<E extends GuildEndpoint>(
		endpoint: E,
		handler: (
			context: DashboardContext,
			request: RequestOutput<E>
		) => ResponseInput<E> | Promise<ResponseInput<E>>,
		access: AccessOptions<RequestOutput<E>>
	): void {
		handlers.set(endpointKey(endpoint), {
			endpoint,
			run: async (request: RequestOutput<E>, deadline: number) => {
				try {
					return await handler(await authorize(request, deadline, access), request);
				} catch (error) {
					if (error instanceof RpcError) throw error;
					captureError(error, "Process a dashboard request.", {
						guildId: request.guildId
					});
					throw new RpcError("INTERNAL", UNEXPECTED_FAILURE);
				}
			}
		});
	}

	account(guildsEndpoint, getGuilds);
	account(developerModeEndpoint, setDeveloperMode);
	account(developerGuildsEndpoint, getDeveloperGuilds);
	// A viewer's own age confirmation takes no server, so it can be read and withdrawn anywhere.
	account(ageConfirmationEndpoint, request => getAgeConfirmation(request.actor));
	account(withdrawAgeEndpoint, request => withdrawAge(request.actor));

	const settings = { level: "settings" } as const;
	const moderation = { level: "moderation" } as const;

	guild(casesEndpoint, getCases, moderation);
	guild(caseEndpoint, getCaseDetail, moderation);
	guild(reportEndpoint, getReport, moderation);
	guild(banRequestEndpoint, getBanRequest, moderation);
	guild(reportContentEndpoint, getReportContent, moderation);
	// Reports and ban requests keep their own reviewer roles: each call checks them.
	guild(reviewReportEndpoint, reviewReport, { level: "moderation", fresh: () => true });
	guild(deleteReportedMessageEndpoint, deleteReportedMessage, {
		level: "moderation",
		fresh: () => true
	});
	guild(punishReportedMemberEndpoint, punishReportedMember, {
		level: "moderation",
		fresh: () => true
	});
	guild(reviewBanRequestEndpoint, reviewBanRequest, {
		level: "moderation",
		fresh: () => true
	});
	guild(caseContentEndpoint, getCaseContent, moderation);
	guild(auditLogEndpoint, getAuditLog, moderation);
	guild(auditExportEndpoint, exportAuditLog, moderation);
	guild(evidenceEndpoint, getEvidence, moderation);
	// Deleting evidence takes the evidence manager roles, which the handler checks with Discord.
	guild(deleteEvidenceEndpoint, deleteEvidence, { level: "moderation", fresh: () => true });
	guild(liveEndpoint, getLive, moderation);
	guild(statisticsEndpoint, getStatistics, moderation);
	guild(memberEndpoint, getMember, moderation);
	guild(memberSearchEndpoint, searchMembers, moderation);
	guild(pluginsEndpoint, getPlugins, settings);
	// A key lets an app set flows going, so it takes the editor's access as it is now.
	guild(pluginKeyCreateEndpoint, createPluginKey, { level: "settings", fresh: () => true });
	guild(pluginKeyRotateEndpoint, rotatePluginKey, { level: "settings", fresh: () => true });
	guild(pluginKeyRevokeEndpoint, revokePluginKey, { level: "settings", fresh: () => true });
	guild(pluginWebhookSetEndpoint, setPluginWebhook, { level: "settings", fresh: () => true });
	guild(pluginWebhookRemoveEndpoint, removePluginWebhook, {
		level: "settings",
		fresh: () => true
	});
	guild(overviewEndpoint, getOverview, moderation);
	guild(confirmAgeEndpoint, confirmAge, { level: "moderation", fresh: () => true });
	// Opening the moderation dashboard doesn't make anyone a reviewer: each call checks that too.
	guild(reviewPlanEndpoint, getReviewPlan, moderation);
	guild(reviewCaseEndpoint, reviewCase, { level: "moderation", fresh: () => true });
	guild(moveCaseEndpoint, moveCase, { level: "moderation", fresh: () => true });
	guild(flagEndpoint, flag, { level: "moderation", fresh: () => true });
	guild(removeAccountLinkEndpoint, removeAccountLink, {
		level: "moderation",
		fresh: () => true
	});
	guild(deleteCaseMessagesEndpoint, deleteCaseMessages, {
		level: "moderation",
		fresh: () => true
	});
	guild(punishCaseMemberEndpoint, punishCaseMemberFromDashboard, {
		level: "moderation",
		fresh: () => true
	});

	// The server's channels and roles count as settings, since they name private channels.
	guild(guildStateEndpoint, getGuildState, { level: "settings", shouldAllowLocked: true });
	guild(guildAccessEndpoint, getGuildAccess, {
		level: "settings",
		fresh: request => request.fresh === true,
		grantsOnly: request => request.grantsOnly === true,
		shouldAllowDenied: true,
		shouldAllowLocked: true
	});
	guild(configEndpoint, getConfig, { level: "settings", shouldAllowLocked: true });
	guild(savedPermissionsEndpoint, getSavedPermissions, {
		level: "settings",
		fresh: () => true,
		shouldAllowLocked: true
	});
	guild(unlockServerEndpoint, unlockServer, {
		level: "settings",
		fresh: () => true,
		shouldAllowLocked: true
	});
	guild(saveConfigEndpoint, saveConfig, settings);
	guild(testFlowsEndpoint, testFlows, settings);
	guild(removePatternLinksEndpoint, removePatternLinks, settings);
	guild(testAltPatternEndpoint, testAltPattern, settings);
	guild(createWebhookEndpoint, createWebhook, { level: "settings", fresh: () => true });
	guild(errorLogEndpoint, getErrorLog, settings);
	guild(deleteErrorsEndpoint, deleteErrors, { level: "settings", fresh: () => true });
	guild(nativeAutoModRulesEndpoint, getNativeAutoModRules, settings);
	guild(customCommandRunsEndpoint, getCustomCommandRuns, settings);
	guild(keyPreviewEndpoint, previewKey, settings);
	guild(redeemKeyEndpoint, redeemKey, settings);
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

	// Role permissions follow gateway events, so a fresh check asks Discord only for the member.
	if (required.some(id => !roles.some(role => role.id === id)))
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

/**
 * Runs each call on the worker that owns its guild. This process owns every shard for now.
 */
const workers = new DashboardWorkers([{ shards: shardIds, call: runLocally }], env.SHARD_COUNT);

/**
 * The server the dashboard's calls arrive on, while it runs.
 */
let server: ReturnType<typeof createServer> | null = null;

/**
 * Starts answering the dashboard over HTTP, when DASHBOARD_API_TOKEN is set. Call it once the
 * guilds are cached.
 *
 * @returns The port it listens on, or null when it doesn't run.
 */
export async function startDashboardApi(): Promise<number | null> {
	if (!env.DASHBOARD_API_TOKEN || server) return null;

	const routes = [...handlers.values()].map(({ endpoint }) => ({
		method: endpoint.method,
		pattern: new RegExp(`^${endpoint.path.replace(":guildId", "(\\d{17,20})")}$`),
		endpoint
	}));
	const expected = digest(`Bearer ${env.DASHBOARD_API_TOKEN}`);
	const started = createServer((request, response) => {
		void answer(request, response, routes, expected);
	});

	await new Promise<void>((resolve, reject) => {
		started.once("error", reject);
		started.listen(env.DASHBOARD_API_PORT, () => {
			started.off("error", reject);
			resolve();
		});
	});

	server = started;
	const { port } = started.address() as AddressInfo;

	log.info({ component: "dashboard" }, `Answering the dashboard on port ${port}.`);
	return port;
}

/**
 * Stops taking calls and waits for the running ones to finish.
 */
export async function stopDashboardApi(): Promise<void> {
	const stopping = server;

	if (!stopping) return;

	server = null;
	const closed = new Promise<void>(resolve => stopping.close(() => resolve()));

	stopping.closeIdleConnections();
	await closed;
}

/**
 * A path the server answers.
 */
interface Route {
	method: string;
	pattern: RegExp;
	endpoint: Endpoint;
}

/**
 * Answers one call: checks the token, finds the endpoint, validates the request, runs it on the
 * guild's worker and validates the response.
 *
 * @param request The HTTP request.
 * @param response The HTTP response.
 * @param routes The paths the server answers.
 * @param expected The digest of the expected Authorization header.
 */
async function answer(
	request: IncomingMessage,
	response: ServerResponse,
	routes: readonly Route[],
	expected: Buffer
): Promise<void> {
	try {
		if (!timingSafeEqual(digest(request.headers.authorization ?? ""), expected))
			throw new RpcError("UNAUTHORIZED", "The dashboard's token is wrong.");

		const url = new URL(request.url ?? "/", "http://bot");
		let guildId: string | undefined;
		const route = routes.find(candidate => {
			const match =
				candidate.method === request.method && candidate.pattern.exec(url.pathname);

			if (match) guildId = match[1];
			return match;
		});

		if (!route) throw new RpcError("NOT_FOUND", "There's no such endpoint.");

		const header = Number(request.headers[DEADLINE_HEADER]);
		const deadline = Math.min(
			Number.isFinite(header) ? header : Date.now() + DefaultDeadline,
			Date.now() + MaximumDeadline
		);
		const input: unknown = JSON.parse(
			request.method === "GET"
				? (url.searchParams.get("input") ?? "{}")
				: await readBody(request)
		);

		if (typeof input !== "object" || input === null || Array.isArray(input))
			throw new RpcError("BAD_REQUEST", "The request must be a JSON object.");

		// The path and the header win over the body, so a call can't name another guild or user.
		const parsed = route.endpoint.request.safeParse({
			...input,
			actor: request.headers[USER_HEADER],
			...(guildId ? { guildId } : {})
		});

		if (!parsed.success)
			throw new RpcError(
				"BAD_REQUEST",
				parsed.error.issues
					.map(issue => `${issue.path.join(".")}: ${issue.message}`)
					.join("; ")
			);

		const key = endpointKey(route.endpoint);
		const result = GATHERED.has(route.endpoint)
			? (
					await Promise.all(
						workers.all().map(worker => worker.call(key, parsed.data, deadline))
					)
				).flat()
			: await (guildId ? workers.forGuild(guildId) : workers.any()).call(
					key,
					parsed.data,
					deadline
				);
		const checked = route.endpoint.response.safeParse(result);

		if (!checked.success) {
			captureError(
				new TypeError(
					`The "${key}" handler returned a response that fails its schema.`
				),
				"Answer a dashboard request.",
				{ guildId }
			);
			throw new RpcError("INTERNAL", UNEXPECTED_FAILURE);
		}

		send(response, 200, checked.data);
	} catch (error) {
		if (error instanceof SyntaxError)
			return send(response, 400, {
				code: "BAD_REQUEST",
				message: "The request isn't JSON."
			});
		if (error instanceof RpcError)
			return send(response, STATUSES[error.code] ?? 422, {
				code: error.code,
				message: error.message
			});

		captureError(error, "Answer a dashboard request.");
		send(response, 500, { code: "INTERNAL", message: UNEXPECTED_FAILURE });
	}
}

/**
 * The HTTP status for each failure code. Any other code is a handler's own rejection.
 */
const STATUSES: Partial<Record<string, number>> = {
	BAD_REQUEST: 400,
	UNAUTHORIZED: 401,
	NOT_FOUND: 404,
	TOO_LARGE: 413,
	INTERNAL: 500
};

/**
 * Reads a request's body, up to its limit.
 *
 * @param request The HTTP request.
 * @returns The body as text.
 * @throws RpcError when the body is too big.
 */
async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;

	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MaximumBodyBytes) throw new RpcError("TOO_LARGE", "The request is too big.");
		chunks.push(chunk);
	}

	return Buffer.concat(chunks).toString("utf8");
}

/**
 * Sends a JSON response.
 *
 * @param response The HTTP response.
 * @param status The status.
 * @param body The body.
 */
function send(response: ServerResponse, status: number, body: unknown | EndpointFailure): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/**
 * Hashes a secret, so comparing two takes the same time whatever their lengths.
 *
 * @param value The secret.
 * @returns Its SHA-256.
 */
function digest(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}
