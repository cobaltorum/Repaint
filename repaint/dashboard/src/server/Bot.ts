import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Redis } from "ioredis";
import { getCookie, setCookie } from "@tanstack/react-start/server";
import {
	RpcError,
	createRpcClient,
	type Contract,
	type RequestInput,
	type ResponseOutput,
	type RpcClient
} from "@repaint/rpc";
import { RedisTransport } from "@repaint/rpc/redis";
import { rpcRequestDeveloperMode, rpcRequestGuildAccess } from "@repaint/dashboard-contracts";
import { getDashboardEnvironment } from "./Environment";
import { guildIconUrl } from "./Discord";
import { confirmDiscordAuthorization, getSessionGuilds, requireSession } from "./Session";

/**
 * Retains the command connection across development hot reloads, alongside the bot client.
 */
const sharedRedis = globalThis as typeof globalThis & {
	/**
	 * Resolves to the publisher/session connection after its initial ready check.
	 */
	repaintDashboardRedis?: ReturnType<typeof connectRedis>;
};

/**
 * Gets the required shared Redis connection.
 *
 * @returns The connected Redis client.
 */
export function getRedis(): Promise<Redis> {
	return (sharedRedis.repaintDashboardRedis ??= connectRedis().catch(error => {
		sharedRedis.repaintDashboardRedis = undefined;
		throw error;
	}));
}

/**
 * Connects the dashboard to its shared Redis store.
 *
 * @returns The connected Redis client.
 */
async function connectRedis(): Promise<Redis> {
	const { redisUrl } = getDashboardEnvironment();

	const client = new Redis(redisUrl, {
		lazyConnect: true,
		enableOfflineQueue: false,
		autoResendUnfulfilledCommands: false,
		maxRetriesPerRequest: 1,
		connectTimeout: 10000
	});
	client.on("error", error => console.error("The dashboard Redis client failed.", error));

	try {
		await client.connect();
	} catch (error) {
		client.disconnect();
		throw error;
	}
	return client;
}

/**
 * A fixed-window request limit.
 */
export interface RateLimit {
	/**
	 * The maximum number of operations allowed in one window.
	 */
	readonly maximum: number;

	/**
	 * The length of one window in milliseconds.
	 */
	readonly window: number;
}

/**
 * The atomic Redis fixed-window rate-limit script.
 */
const RateLimitScript = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
	redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return count
`;

/**
 * Enforces a rate limit for a security-sensitive operation.
 *
 * @param bucket The stable operation name.
 * @param identity The session or client identity being limited.
 * @param limit The fixed-window limit to enforce.
 * @throws If the operation exceeds its allowed rate.
 */
export async function enforceRateLimit(
	bucket: string,
	identity: string,
	limit: RateLimit
): Promise<void> {
	const key = `repaint:rate:${bucket}:${hashIdentity(identity)}`;
	const redis = await getRedis();

	const count = Number(await redis.eval(RateLimitScript, 1, key, String(limit.window)));

	if (count > limit.maximum) {
		throw new Error("Too many requests. Try again shortly.");
	}
}

/**
 * Uses a signed anonymous cookie for OAuth rate limits without retaining client IP addresses.
 * A separate distributed global budget bounds clients that repeatedly discard their cookies.
 *
 * @returns A verified anonymous browser identity.
 */
export function getClientIdentity(): string {
	const environment = getDashboardEnvironment();
	const name = environment.secureCookies
		? "__Host-repaint_dashboard_client"
		: "repaint_dashboard_client";
	const cookie = getCookie(name);
	if (cookie && cookie.length <= 160) {
		const [id, signature] = cookie.split(".");
		if (id && signature && /^[a-f0-9]{64}$/.test(id)) {
			const expected = createHmac("sha256", environment.sessionSecret)
				.update(id)
				.digest("hex");
			const actual = Buffer.from(signature);
			const trusted = Buffer.from(expected);
			if (actual.length === trusted.length && timingSafeEqual(actual, trusted)) return id;
		}
	}
	const id = randomBytes(32).toString("hex");
	const signature = createHmac("sha256", environment.sessionSecret).update(id).digest("hex");
	setCookie(name, `${id}.${signature}`, {
		httpOnly: true,
		secure: environment.secureCookies,
		sameSite: "lax",
		path: "/",
		maxAge: 900
	});
	return id;
}

/**
 * Hashes a sensitive rate-limit identity before storing it.
 *
 * @param identity The raw session ID or client address.
 * @returns The SHA-256 digest of the identity.
 */
function hashIdentity(identity: string): string {
	return createHash("sha256").update(identity).digest("base64url");
}

/**
 * Process-owned client retained across Vite module reloads to avoid duplicate subscriptions.
 */
const shared = globalThis as typeof globalThis & {
	/**
	 * Resolves only after the reply subscription is ready to receive results.
	 */
	repaintBotClient?: Promise<RpcClient>;
};

/**
 * Shares a single bot client across requests and development hot reloads.
 * A failed connection is removed so a later request can reconnect.
 *
 * @returns The connected process-wide client.
 */
export function bot(): Promise<RpcClient> {
	shared.repaintBotClient ??= connect().catch(error => {
		shared.repaintBotClient = undefined;
		throw error;
	});
	return shared.repaintBotClient;
}

/**
 * Calls the bot and explains a missing reply without retrying, so mutations never run twice.
 *
 * @param contract The call to make.
 * @param input The call's request.
 * @param options The deadline and the message shown when the bot doesn't answer.
 * @returns The bot's response.
 * @throws If the bot rejects the call, or doesn't answer before the deadline.
 */
export async function callBot<C extends Contract>(
	contract: C,
	input: RequestInput<C>,
	options: {
		/**
		 * Milliseconds to wait for the reply. Defaults to 10 seconds.
		 */
		timeout?: number;

		/**
		 * Shown when the bot doesn't answer.
		 */
		unansweredMessage?: string;
	} = {}
): Promise<ResponseOutput<C>> {
	try {
		return await (await bot()).send(contract, input, { timeout: options.timeout ?? 10_000 });
	} catch (error) {
		if (
			error instanceof RpcError &&
			(error.code === "TIMEOUT" || error.code === "UNAVAILABLE")
		)
			throw new Error(
				options.unansweredMessage ??
					"The bot did not respond. Reload before retrying a change."
			);
		throw error;
	}
}

/**
 * Opens the reply subscription on a duplicate of the dashboard's command connection.
 *
 * @returns The client after Redis acknowledges its reply subscription.
 */
async function connect(): Promise<RpcClient> {
	const client = createRpcClient({
		transport: new RedisTransport({
			redis: await getRedis(),
			onError: error => console.error("The dashboard bot subscription failed.", error)
		}),
		namespace: getDashboardEnvironment().clientId
	});
	await client.connect();
	return client;
}

/**
 * How long a server's access answer is reused for reads, so opening a page doesn't ask the bot
 * again for every panel on it. Changes always ask again.
 */
const AccessLifetime = 30_000;

/**
 * The most access answers kept, oldest dropped first.
 */
const MaximumCachedAccess = 5_000;

/**
 * Recent access answers for reads, by session and server.
 */
const cachedAccess = new Map<
	string,
	{ at: number; access: Promise<ResponseOutput<typeof rpcRequestGuildAccess>> }
>();

/**
 * Gets the session for a call to a bot endpoint that checks the user's access itself, so the
 * dashboard doesn't check it a second time. A change first confirms Discord still accepts the
 * sign-in.
 *
 * @param isChange Whether the call changes anything.
 * @returns The session.
 */
export async function requireCaller(isChange = false) {
	const session = await requireSession();

	if (isChange) await confirmDiscordAuthorization(session);

	return session;
}

/**
 * Asks the bot what a user may do in a server, reusing a recent answer for reads.
 *
 * @param request The server, the user, and how to check.
 * @returns The user's access.
 */
function getGuildAccess(
	sessionId: string,
	request: RequestInput<typeof rpcRequestGuildAccess>
): Promise<ResponseOutput<typeof rpcRequestGuildAccess>> {
	if (request.fresh) return callBot(rpcRequestGuildAccess, request);

	const key = `${sessionId}:${request.guildId}:${request.grantsOnly === true}`;
	const known = cachedAccess.get(key);

	if (known && Date.now() - known.at < AccessLifetime) return known.access;

	const access = callBot(rpcRequestGuildAccess, request);

	// A failed answer isn't kept, so the next read asks again.
	access.catch(() => cachedAccess.get(key)?.access === access && cachedAccess.delete(key));
	cachedAccess.delete(key);
	cachedAccess.set(key, { at: Date.now(), access });

	if (cachedAccess.size > MaximumCachedAccess)
		cachedAccess.delete(cachedAccess.keys().next().value!);

	return access;
}

/**
 * Forgets the access answers kept for a server, after its dashboard grants change.
 *
 * @param guildId The server.
 */
export function forgetGuildAccess(guildId: string): void {
	for (const key of cachedAccess.keys())
		if (key.split(":")[1] === guildId) cachedAccess.delete(key);
}

/**
 * Checks that the signed-in user may open a server, at the level asked.
 *
 * @param guildId The server.
 * @param force Whether to confirm with Discord first, as a change does.
 * @param level What the call needs: the settings, or only the moderation dashboard.
 * @returns The session, the server, and what the user may do there.
 * @throws When the user may not.
 */
export async function authorize(
	guildId: string,
	force = false,
	level: "settings" | "moderation" = "settings"
) {
	const session = await requireSession();
	const isRequested = (entry: { id: string }) => entry.id === guildId;

	// A change only has to confirm Discord still accepts the sign-in: the bot asks Discord for the
	// member and their roles, so the session's server list only has to name this server.
	if (force) await confirmDiscordAuthorization(session);

	let guild = (force ? session.guilds : await getSessionGuilds(session)).find(isRequested);

	if (!guild) {
		// A developer needn't be in the server. The bot decides that, here and in the check below.
		const { isOn } = await callBot(rpcRequestDeveloperMode, { actor: session.user.id });

		if (!isOn && force) guild = (await getSessionGuilds(session, true)).find(isRequested);
		if (!isOn && !guild) throw new Error("You don't have permission to manage this server.");
	}

	const access = await getGuildAccess(session.id, {
		guildId,
		actor: session.user.id,
		// An old list can't rule out a permission, so a fresh check looks for itself.
		grantsOnly: !force && !guild?.manageable,
		fresh: force
	});

	if (level === "settings" && !access.allowed)
		throw new Error("You don't have access to this server's settings.");
	if (level === "moderation" && !access.canModerate)
		throw new Error("You don't have access to this server's moderation dashboard.");

	const { developer } = access;

	if (!guild && developer)
		guild = {
			id: guildId,
			name: developer.name,
			iconUrl: guildIconUrl(guildId, developer.icon),
			manageable: false
		};
	if (!guild) throw new Error("You don't have permission to manage this server.");

	return {
		session,
		guild,
		canManageAccess: access.canManageAccess,
		canEditSettings: access.allowed,
		canModerate: access.canModerate,
		isDeveloper: developer !== null,
		lockedCommands: access.lockedCommands
	};
}
