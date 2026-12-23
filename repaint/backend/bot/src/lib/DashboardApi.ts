import { DEADLINE_HEADER, USER_HEADER } from "@repaint/dashboard-contracts";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { RpcError } from "@repaint/rpc";
import { z } from "zod";
import { DashboardAccess, resolveDashboardAccess } from "@repaint/config";
import { DashboardAccessRequest, DashboardContext, DashboardError } from "@lib/Dashboard.js";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { client, log, shardIds } from "@root/Runtime.js";
import { env } from "@root/Env.js";
import { DashboardWorkers } from "@root/Workers.js";
import { MigrationLock } from "@lib/MigrationLock.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { isDeveloperModeOn } from "@lib/DeveloperMode.js";

/**
 * The message sent for failures that aren't the user's to fix.
 */
const UNEXPECTED_FAILURE =
	"The bot could not complete this request. Check its permissions and selected channel.";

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
 * A Discord ID, as the path and the user header carry it.
 */
export const Snowflake = z.string().regex(/^\d{17,20}$/);

/**
 * A record's ID within its server.
 */
export const RecordId = z.number().int().min(1).max(2_147_483_647);

/**
 * A record's ID within its server, read from the path.
 */
export const RecordIdParam = z.coerce.number().int().min(1).max(2_147_483_647);

/**
 * The methods a route file may export.
 */
export const ROUTE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export type RouteMethod = (typeof ROUTE_METHODS)[number];

/**
 * A route's params or input schema, or none.
 */
type Schema = z.ZodObject | undefined;

/**
 * What a schema parses to, or an empty object without one.
 */
type Parsed<S extends Schema> = S extends z.ZodObject ? z.output<S> : Record<string, never>;

/**
 * What the dashboard sends for a schema, or nothing without one.
 */
type Sent<S extends Schema> = S extends z.ZodObject ? z.input<S> : Record<string, never>;

/**
 * What a handler receives.
 */
interface ServiceRequest<P extends Schema, I extends Schema> {
	/**
	 * The path's parameters other than `guildId`, parsed by the route's `params`.
	 */
	params: Parsed<P>;

	/**
	 * The query of a GET, or the body of any other method, parsed by the route's `input`.
	 */
	input: Parsed<I>;

	/**
	 * When the dashboard stops waiting, in epoch milliseconds.
	 */
	deadline: number;
}

interface AccountRequest<P extends Schema, I extends Schema> extends ServiceRequest<P, I> {
	/**
	 * The signed-in user the dashboard calls for.
	 */
	actor: string;
}

interface GuildRequest<P extends Schema, I extends Schema> extends AccountRequest<P, I> {
	/**
	 * The guild, its config and the user's checked access.
	 */
	context: DashboardContext;
}

interface BaseOptions<P extends Schema, I extends Schema> {
	/**
	 * Parses the path's parameters other than `guildId`. They arrive as text, so use `z.coerce`
	 * for numbers.
	 */
	params?: P;

	/**
	 * Parses the query of a GET, or the body of any other method.
	 */
	input?: I;
}

/**
 * A route that names no user, such as checking which guilds the bot is in.
 */
interface ServiceOptions<P extends Schema, I extends Schema, O> extends BaseOptions<P, I> {
	access: "service";

	/**
	 * Asks every worker and joins their answers, for lists that span guilds.
	 */
	gathered?: boolean;

	handler(request: ServiceRequest<P, I>): O | Promise<O>;
}

/**
 * A route about the signed-in user rather than a guild.
 */
interface AccountOptions<P extends Schema, I extends Schema, O> extends BaseOptions<P, I> {
	access: "account";

	/**
	 * Asks every worker and joins their answers, for lists that span guilds.
	 */
	gathered?: boolean;

	handler(request: AccountRequest<P, I>): O | Promise<O>;
}

/**
 * A route under `/guilds/$guildId`. Its handler runs only after the guild is found on this worker
 * and the user's access is checked.
 */
interface GuildOptions<P extends Schema, I extends Schema, O> extends BaseOptions<P, I> {
	/**
	 * `settings` for the server's settings and anything that names its private channels, or
	 * `moderation` for the moderation dashboard, which everyone with settings access may open too.
	 * Every route says, so none is opened to moderators by accident.
	 */
	access: "settings" | "moderation";

	/**
	 * Whether to check Discord again instead of using cached membership. Changes should.
	 */
	fresh?: boolean | ((input: Parsed<I>) => boolean);

	/**
	 * Whether to skip users who couldn't have an explicit grant.
	 */
	grantsOnly?(input: Parsed<I>): boolean;

	/**
	 * Runs the handler even when access is denied, so it can report the denial.
	 */
	shouldAllowDenied?: boolean;

	/**
	 * Answers while the server waits for its v1 command permissions too.
	 */
	shouldAllowLocked?: boolean;

	handler(request: GuildRequest<P, I>): O | Promise<O>;
}

type AnyOptions =
	| ServiceOptions<Schema, Schema, unknown>
	| AccountOptions<Schema, Schema, unknown>
	| GuildOptions<Schema, Schema, unknown>;

/**
 * One method of a route file.
 */
export interface Route<Input = unknown, Output = unknown> {
	readonly options: AnyOptions;

	/**
	 * What the dashboard sends and gets back, read by `bun run routes:generate`. Never set.
	 */
	readonly types?: { input: Input; output: Output };
}

/**
 * Every route made by `createRoute`, so the loader can tell them from other exports.
 */
const created = new WeakSet<Route>();

/**
 * Defines one method of a route. Export it from a file under `src/routes` named for the method,
 * such as `export const GET = createRoute({ ... })`. The file's path is the URL: folders and
 * files starting with `$` are parameters, and PascalCase file names become kebab-case.
 *
 * @param options The access it needs, its schemas and its handler.
 * @returns The route.
 */
export function createRoute<P extends Schema = undefined, I extends Schema = undefined, O = never>(
	options: GuildOptions<P, I, O>
): Route<Sent<I>, Awaited<O>>;
export function createRoute<P extends Schema = undefined, I extends Schema = undefined, O = never>(
	options: AccountOptions<P, I, O>
): Route<Sent<I>, Awaited<O>>;
export function createRoute<P extends Schema = undefined, I extends Schema = undefined, O = never>(
	options: ServiceOptions<P, I, O>
): Route<Sent<I>, Awaited<O>>;
export function createRoute(options: AnyOptions): Route {
	const route: Route = Object.freeze({ options });

	created.add(route);
	return route;
}

/**
 * A route the server answers, with its URL pattern.
 */
interface LoadedRoute {
	method: RouteMethod;
	path: string;
	segments: readonly string[];
	route: Route;
}

/**
 * The routes this process answers, most specific first.
 */
const routes: LoadedRoute[] = [];

/**
 * Turns a route file's place under `src/routes` into its URL path.
 *
 * @param parts The folders and file name, such as `["guilds", "$guildId", "SavedPermissions.ts"]`.
 * @returns The path, such as `/guilds/:guildId/saved-permissions`.
 */
export function routePath(parts: readonly string[]): string {
	return parts
		.map((part, index) => {
			const name = index === parts.length - 1 ? part.replace(/\.(js|ts)$/, "") : part;

			if (name.startsWith("$")) return `:${name.slice(1)}`;
			return name.replace(/(?<=[a-z0-9])([A-Z])/g, "-$1").toLowerCase();
		})
		.reduce((path, segment) => `${path}/${segment}`, "");
}

/**
 * Adds a route, after checking its parameters match its path.
 *
 * @param method The HTTP method.
 * @param path The URL path, with `:name` parameters.
 * @param route The route.
 * @throws Error when the route doesn't fit its path or repeats another.
 */
export function registerRoute(method: RouteMethod, path: string, route: Route): void {
	const segments = path.split("/").slice(1);
	const names = segments.filter(segment => segment.startsWith(":")).map(name => name.slice(1));
	const isGuild = route.options.access === "settings" || route.options.access === "moderation";
	const expected = names.filter(name => name !== "guildId").sort();
	const declared = Object.keys(route.options.params?.shape ?? {}).sort();

	if (isGuild !== names.includes("guildId"))
		throw new Error(`${method} ${path}: only guild routes may have a guildId parameter.`);
	if (expected.join() !== declared.join())
		throw new Error(
			`${method} ${path}: its params schema must parse ${expected.join(", ")}.`
		);
	if (routes.some(other => other.method === method && other.path === path))
		throw new Error(`${method} ${path} is defined twice.`);

	routes.push({ method, path, segments, route });
	// Literal segments win over parameters, so `/cases/stats` beats `/cases/:caseId`.
	routes.sort((left, right) => {
		for (
			let index = 0;
			index < Math.min(left.segments.length, right.segments.length);
			index++
		) {
			const leftParam = left.segments[index]!.startsWith(":");

			if (leftParam !== right.segments[index]!.startsWith(":")) return leftParam ? 1 : -1;
		}

		return 0;
	});
}

/**
 * Loads every route file under a folder. Call it once, before the server starts.
 *
 * @param directory The routes folder.
 */
export async function loadRoutes(
	directory = new URL("../routes/", import.meta.url)
): Promise<void> {
	for (const parts of discover(directory)) {
		const file = new URL(parts.map(part => encodeURIComponent(part)).join("/"), directory);
		// bun-ignore TS100064 every route file is an entry point of the executable
		const module = (await import(file.href)) as Record<string, unknown>;

		for (const [name, value] of Object.entries(module)) {
			if (!ROUTE_METHODS.includes(name as RouteMethod)) continue;
			if (!created.has(value as Route))
				throw new Error(`${file.href}: export ${name} must be made by createRoute.`);

			registerRoute(name as RouteMethod, routePath(parts), value as Route);
		}
	}
}

/**
 * Lists route files under a folder, as their folders and file name.
 */
function discover(directory: URL, parents: readonly string[] = []): string[][] {
	return fs
		.readdirSync(directory, { withFileTypes: true })
		.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
		.flatMap(entry => {
			if (entry.isDirectory())
				return discover(new URL(`${encodeURIComponent(entry.name)}/`, directory), [
					...parents,
					entry.name
				]);
			if (!entry.isFile() || !/\.(js|ts)$/.test(entry.name)) return [];
			if (/\.(d|test|spec)\.(js|ts)$/.test(entry.name)) return [];

			return [[...parents, entry.name]];
		});
}

/**
 * Finds the route for a request.
 *
 * @param method The HTTP method.
 * @param pathname The URL path.
 * @returns The route and the path's parameters, or null.
 */
export function matchRoute(
	method: string,
	pathname: string
): { loaded: LoadedRoute; params: Record<string, string> } | null {
	const parts = pathname.split("/").slice(1);

	for (const loaded of routes) {
		if (loaded.method !== method || loaded.segments.length !== parts.length) continue;

		const params: Record<string, string> = {};
		const isMatch = loaded.segments.every((segment, index) => {
			const part = decodeURIComponent(parts[index]!);

			if (!segment.startsWith(":")) return segment === part;
			params[segment.slice(1)] = part;
			return part.length > 0;
		});

		if (isMatch) return { loaded, params };
	}

	return null;
}

/**
 * What a worker needs to run a route: everything already parsed.
 */
interface RouteCall {
	guildId: string | null;
	params: Record<string, unknown>;
	input: Record<string, unknown>;
	actor: string | null;
}

/**
 * Runs a route's handler on this worker.
 *
 * @param key The route's method and path.
 * @param call The parsed request.
 * @param deadline When the dashboard stops waiting.
 * @returns The handler's response.
 */
export async function runLocally(key: string, call: RouteCall, deadline: number): Promise<unknown> {
	const loaded = routes.find(candidate => `${candidate.method} ${candidate.path}` === key);

	if (!loaded) throw new RpcError("NOT_FOUND", "This worker doesn't answer that route.");

	const { options } = loaded.route;
	const request = { params: call.params, input: call.input, actor: call.actor, deadline };

	if (options.access === "service" || options.access === "account")
		return options.handler(request as never);

	try {
		const context = await authorize(
			call.guildId!,
			call.actor!,
			call.input,
			deadline,
			options
		);

		return await options.handler({ ...request, context } as never);
	} catch (error) {
		if (error instanceof RpcError) throw error;
		captureError(error, "Process a dashboard request.", { guildId: call.guildId });
		throw new RpcError("INTERNAL", UNEXPECTED_FAILURE);
	}
}

/**
 * Finds the guild on this worker, loads its configuration and checks the user's access.
 *
 * @param guildId The guild.
 * @param actor The user.
 * @param input The parsed input, for access options that depend on it.
 * @param deadline When the caller stops waiting.
 * @param options The route's access options.
 * @returns The context guild handlers receive.
 * @throws DashboardError when the guild is missing or unavailable, access is denied, or the call
 * expired.
 */
async function authorize(
	guildId: string,
	actor: string,
	input: Record<string, unknown>,
	deadline: number,
	options: GuildOptions<Schema, Schema, unknown>
): Promise<DashboardContext> {
	const guild = client.state.guilds.peek(guildId);

	if (!guild) throw new DashboardError("The bot isn't in this server.");
	if (guild.unavailable) throw new DashboardError("This server is temporarily unavailable.");

	// Every config write sends config_updated, which reloads the cached copy.
	const config = await ConfigManager.getGuildConfig(guild.id);
	const parsed = input as never;
	const result = await checkDashboardAccess({
		guild,
		userId: actor,
		config: config.data.dashboard,
		fresh:
			typeof options.fresh === "function"
				? options.fresh(parsed)
				: (options.fresh ?? false),
		grantsOnly: options.grantsOnly?.(parsed) ?? false
	});

	const isAllowed = options.access === "settings" ? result.allowed : result.canModerate;

	if (!options.shouldAllowDenied && !isAllowed)
		throw new DashboardError(
			options.access === "settings"
				? "You do not have access to this server's settings."
				: "You do not have access to this server's moderation dashboard."
		);
	if (!options.shouldAllowLocked && MigrationLock.isLocked(guild.id))
		throw new DashboardError(
			"This server is locked. Sync its command permissions from v1 on the Commands page to unlock it."
		);
	if (deadline <= Date.now())
		throw new DashboardError("This dashboard request expired. Reload before retrying.");

	return { guild, actor, config, access: result, expiresAt: deadline };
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
 * guilds are cached and the routes are loaded.
 *
 * @returns The port it listens on, or null when it doesn't run.
 */
export async function startDashboardApi(): Promise<number | null> {
	if (!env.DASHBOARD_API_TOKEN || server) return null;

	const expected = digest(`Bearer ${env.DASHBOARD_API_TOKEN}`);
	const started = createServer((request, response) => {
		void answer(request, response, expected);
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
 * Answers one call: checks the token, finds the route, parses the request, and runs it on the
 * guild's worker.
 *
 * @param request The HTTP request.
 * @param response The HTTP response.
 * @param expected The digest of the expected Authorization header.
 */
async function answer(
	request: IncomingMessage,
	response: ServerResponse,
	expected: Buffer
): Promise<void> {
	try {
		if (!timingSafeEqual(digest(request.headers.authorization ?? ""), expected))
			throw new RpcError("UNAUTHORIZED", "The dashboard's token is wrong.");

		const url = new URL(request.url ?? "/", "http://bot");
		const match = matchRoute(request.method ?? "GET", url.pathname);

		if (!match) throw new RpcError("NOT_FOUND", "There's no such route.");

		const { loaded } = match;
		const { options } = loaded.route;
		const { guildId = null, ...rawParams } = match.params;

		if (guildId !== null && !Snowflake.safeParse(guildId).success)
			throw new RpcError("NOT_FOUND", "There's no such route.");

		const actor = Snowflake.safeParse(request.headers[USER_HEADER]);

		if (options.access !== "service" && !actor.success)
			throw new RpcError("BAD_REQUEST", `The ${USER_HEADER} header must name a user.`);

		const header = Number(request.headers[DEADLINE_HEADER]);
		const deadline = Math.min(
			Number.isFinite(header) ? header : Date.now() + DefaultDeadline,
			Date.now() + MaximumDeadline
		);
		const body =
			loaded.method === "GET" ? url.searchParams.get("input") : await readBody(request);
		const input: unknown = JSON.parse(body || "{}");

		if (typeof input !== "object" || input === null || Array.isArray(input))
			throw new RpcError("BAD_REQUEST", "The request must be a JSON object.");

		const call: RouteCall = {
			guildId,
			params: parse(options.params, rawParams),
			input: parse(options.input, input),
			actor: actor.success ? actor.data : null
		};
		const key = `${loaded.method} ${loaded.path}`;
		const result =
			"gathered" in options && options.gathered
				? (
						await Promise.all(
							workers.all().map(worker => worker.call(key, call, deadline))
						)
					).flat()
				: await (guildId ? workers.forGuild(guildId) : workers.any()).call(
						key,
						call,
						deadline
					);

		send(response, 200, result ?? null);
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof URIError)
			return send(response, 400, {
				code: "BAD_REQUEST",
				message: "The request's path or JSON is malformed."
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
 * Parses part of a request with a route's schema. Without one, the part is ignored.
 *
 * @param schema The schema.
 * @param value The part.
 * @returns The parsed value.
 * @throws RpcError when it fails the schema.
 */
function parse(schema: Schema, value: object): Record<string, unknown> {
	if (!schema) return {};

	const parsed = schema.safeParse(value);

	if (!parsed.success)
		throw new RpcError(
			"BAD_REQUEST",
			parsed.error.issues
				.map(issue => `${issue.path.join(".")}: ${issue.message}`)
				.join("; ")
		);

	return parsed.data;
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
function send(response: ServerResponse, status: number, body: unknown): void {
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
