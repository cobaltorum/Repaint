import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { deleteCookie, getCookie, setCookie, getRequestHeader } from "@tanstack/react-start/server";
import { getRedis } from "./Bot";
import { getDashboardEnvironment, log } from "./Environment";
import {
	fetchDiscordGuilds,
	fetchDiscordUser,
	refreshDiscordOAuthToken,
	getDiscordRetryAt,
	isDiscordAuthenticationError,
	type DiscordGuild,
	type DiscordOAuthCredentials,
	type DiscordUser
} from "./Discord";

const MaximumStoredSessionLength = 512 * 1_024;
const SessionLockLifetime = 15_000;
const SessionLockPoll = 100;

/**
 * How long a call waits for the lock: as long as another call can hold it, and a little more.
 * Whoever holds it may be listing the account's servers, which can take Discord several seconds,
 * and a call that gave up sooner showed an error in place of the whole page.
 */
const SessionLockWait = SessionLockLifetime + 1_000;

/**
 * Deletes a key only when its value still identifies the caller.
 */
const CompareAndDeleteScript = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
	return redis.call("DEL", KEYS[1])
end
return 0
`;

/**
 * The runtime validator for data loaded from the shared session store.
 */
const DashboardSessionSchema = z.object({
	id: z.string().min(32).max(128),
	csrfToken: z.string().min(32).max(128),
	user: z.object({
		id: z.string().regex(/^\d{17,20}$/),
		username: z.string().max(64),
		displayName: z.string().max(128),
		avatarUrl: z.string().url().nullable()
	}),
	expiresAt: z.number().int().positive(),
	guilds: z
		.array(
			z.object({
				id: z.string().regex(/^\d{17,20}$/),
				manageable: z.boolean().default(false),
				name: z.string().max(256),
				iconUrl: z.string().url().nullable()
			})
		)
		.max(500),
	guildsFetchedAt: z.number().int().nonnegative(),
	guildsRetryAt: z.number().int().nonnegative().default(0),
	accessToken: z.string().min(1).max(4_096),
	refreshToken: z.string().min(1).max(4_096),
	tokenExpiresAt: z.number().int().positive()
});

/**
 * Replaces the per-user session atomically during concurrent sign-ins.
 */
const ReplaceSessionScript = `
local previous = redis.call('GET', KEYS[2])
if previous then redis.call('DEL', ARGV[4] .. previous) end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[3])
return 1
`;

/**
 * Replaces any previous session for a Discord user.
 *
 * @param session The new session to retain until its absolute expiration.
 */
export async function replaceUserSession(session: DashboardSession): Promise<void> {
	const redis = await getRedis();
	await redis.eval(
		ReplaceSessionScript,
		2,
		getSessionKey(session.id),
		getUserSessionKey(session.user.id),
		session.id,
		JSON.stringify(session),
		String(session.expiresAt - Date.now()),
		getSessionKey("")
	);
}

/**
 * Reads and validates session data from the shared store.
 *
 * @param sessionId The opaque session identifier.
 * @returns The valid session, or null for absent or invalid entries.
 */
export async function readSession(sessionId: string): Promise<DashboardSession | null> {
	if (sessionId.length > 128) return null;
	const redis = await getRedis();
	const value = await redis.get(getSessionKey(sessionId));
	if (!value || value.length > MaximumStoredSessionLength) return null;
	try {
		const stored = JSON.parse(value);
		const result = DashboardSessionSchema.safeParse(stored);
		if (!result.success) return null;
		if (
			Array.isArray(stored.guilds) &&
			stored.guilds.some(
				(guild: { manageable?: unknown }) => typeof guild.manageable !== "boolean"
			)
		)
			result.data.guildsFetchedAt = 0;
		return result.data;
	} catch {
		return null;
	}
}

/**
 * Persists an existing session without extending or reviving it.
 *
 * @param session The changed session.
 */
export async function writeSession(session: DashboardSession): Promise<void> {
	const lifetime = session.expiresAt - Date.now();
	if (lifetime <= 0) return;
	const redis = await getRedis();
	await redis.set(getSessionKey(session.id), JSON.stringify(session), "PX", lifetime, "XX");
}

/**
 * Revokes a session and removes its per-user pointer if it still matches.
 *
 * @param sessionId The opaque session identifier.
 * @param userId The associated Discord user ID, when known.
 */
export async function removeSession(sessionId: string, userId?: string): Promise<void> {
	const redis = await getRedis();
	await redis.del(getSessionKey(sessionId));
	if (userId) await redis.eval(CompareAndDeleteScript, 1, getUserSessionKey(userId), sessionId);
}

/**
 * Serializes sensitive session changes, including Discord token refreshes.
 *
 * @param sessionId The session or user lock identity.
 * @param operation The operation to perform while holding the shared lock.
 * @returns The operation result.
 */
export async function withSessionLock<Value>(
	sessionId: string,
	operation: () => Promise<Value>
): Promise<Value> {
	const redis = await getRedis();
	const key = `repaint:session-lock:${sessionId}`;
	const token = randomBytes(32).toString("base64url");
	const giveUpAt = Date.now() + SessionLockWait;

	do {
		const acquired = await redis.set(key, token, "PX", SessionLockLifetime, "NX");
		if (acquired) {
			try {
				return await operation();
			} finally {
				await redis.eval(CompareAndDeleteScript, 1, key, token);
			}
		}
		await new Promise(resolve => setTimeout(resolve, SessionLockPoll));
	} while (Date.now() < giveUpAt);

	throw new Error("The session is busy. Try again shortly.");
}

/**
 * Creates the namespaced key for one opaque session.
 *
 * @param sessionId The session identifier.
 * @returns The Redis key.
 */
function getSessionKey(sessionId: string): string {
	return `repaint:session:${sessionId}`;
}

/**
 * Creates a per-user session pointer without storing the raw Discord ID in its key.
 *
 * @param userId The Discord user ID.
 * @returns The Redis key.
 */
function getUserSessionKey(userId: string): string {
	return `repaint:user-session:${createHash("sha256").update(userId).digest("base64url")}`;
}

/**
 * Pages a visitor can be sent back to after signing in. Anything else returns to the server list,
 * so the cookie can't be used to redirect elsewhere.
 */
export const RETURN_PATH_PATTERN =
	/^(?:\/redeem(?:\?guild=\d{17,20})?|\/moderation(?:\/\d{17,20})?)$/;

/**
 * How long a return path is kept while the visitor signs in, in seconds.
 */
const RETURN_PATH_MAX_AGE = 600;

/**
 * Gets the return path cookie's name, with the secure prefix when cookies are secure.
 *
 * @returns The cookie's name.
 */
function cookieName(): string {
	return getDashboardEnvironment().secureCookies
		? "__Host-repaint_dashboard_return"
		: "repaint_dashboard_return";
}

/**
 * Remembers the page to come back to after signing in.
 *
 * @param path The page's path, already checked against {@link RETURN_PATH_PATTERN}.
 */
export function writeReturnPath(path: string): void {
	setCookie(cookieName(), path, {
		httpOnly: true,
		secure: getDashboardEnvironment().secureCookies,
		sameSite: "lax",
		path: "/",
		maxAge: RETURN_PATH_MAX_AGE
	});
}

/**
 * Reads and clears the page to come back to after signing in.
 *
 * @returns The page's path, or the server list when none was remembered.
 */
export function consumeReturnPath(): string {
	const name = cookieName();
	const path = getCookie(name);

	// A __Host- cookie must be Secure even when it's deleted.
	if (path !== undefined)
		deleteCookie(name, { path: "/", secure: getDashboardEnvironment().secureCookies });

	return path && RETURN_PATH_PATTERN.test(path) ? path : "/";
}

const DevelopmentSessionCookieName = "repaint_dashboard_session";
const ProductionSessionCookieName = "__Host-repaint_dashboard_session";
const DevelopmentOAuthStateCookieName = "repaint_dashboard_oauth_state";
const ProductionOAuthStateCookieName = "__Host-repaint_dashboard_oauth_state";
const SessionLifetime = 12 * 60 * 60 * 1_000;
const GuildCacheLifetime = 5 * 60_000;

/** How old a server list may get before a page waits for a new one, rather than using it while it's refreshed. */
const StaleGuildLimit = 30 * 60_000;

/** The server-list refreshes running in this process, so a page's calls start one between them. */
const guildRefreshes = new Map<string, Promise<DiscordGuild[]>>();

/** How long a confirmed sign-in is trusted before another change asks Discord again. */
const AuthorizationLifetime = 15_000;

/** How many confirmed sign-ins are remembered before the oldest is forgotten. */
const MaximumConfirmedSessions = 10_000;

/** When Discord last accepted each session's sign-in, by session ID. */
const confirmedAt = new Map<string, number>();
const OAuthStateLifetime = 10 * 60;

/** One authenticated dashboard session. */
export interface DashboardSession {
	/** The opaque ID stored in the session cookie. */
	readonly id: string;

	/**
	 * The CSRF token required by state-changing server functions.
	 */
	readonly csrfToken: string;

	/** The Discord user that owns the session. */
	readonly user: DiscordUser;

	/** The time at which the dashboard session expires. */
	readonly expiresAt: number;

	/** The cached guilds the user can manage. */
	guilds: DiscordGuild[];

	/** The time at which the guild cache was populated. */
	guildsFetchedAt: number;

	/**
	 * The next allowed OAuth guild refresh after a rate limit.
	 */
	guildsRetryAt: number;

	/** The active Discord bearer token. */
	accessToken: string;

	/** The Discord token used to renew API access. */
	refreshToken: string;

	/** The time at which the Discord bearer token expires. */
	tokenExpiresAt: number;
}

/**
 * Creates and stores a cryptographically random OAuth2 state token.
 *
 * @param guildId The server to sync command permissions for, when that's what it's for.
 * @returns The state, ending in the server's ID when there is one.
 */
export function createOAuthState(guildId?: string): string {
	const state = guildId ? `${createToken()}.${guildId}` : createToken();
	const { secureCookies } = getDashboardEnvironment();

	setCookie(getOAuthStateCookieName(), state, {
		httpOnly: true,
		maxAge: OAuthStateLifetime,
		path: "/",
		sameSite: "lax",
		secure: secureCookies
	});

	return state;
}

/**
 * Consumes and validates the OAuth2 state returned by Discord.
 *
 * @param state The state returned with the authorization code.
 * @returns Whether the state matches the request-bound cookie.
 */
export function consumeOAuthState(state: string): boolean {
	const cookieName = getOAuthStateCookieName();
	const expected = getCookie(cookieName);
	deleteCookie(cookieName, {
		path: "/",
		secure: getDashboardEnvironment().secureCookies
	});

	return state.length <= 128 && expected !== undefined && safelyEqual(expected, state);
}

/**
 * Creates an authenticated dashboard session.
 *
 * @param user The authenticated Discord user.
 * @param guilds The guilds the user can manage.
 * @param credentials The user's Discord OAuth2 credentials.
 * @returns The newly created session.
 */
export async function createSession(
	user: DiscordUser,
	guilds: DiscordGuild[],
	credentials: DiscordOAuthCredentials
): Promise<DashboardSession> {
	const session: DashboardSession = {
		id: createToken(),
		csrfToken: createToken(),
		user,
		expiresAt: Date.now() + SessionLifetime,
		guilds,
		guildsFetchedAt: Date.now(),
		guildsRetryAt: 0,
		accessToken: credentials.accessToken,
		refreshToken: credentials.refreshToken,
		tokenExpiresAt: credentials.expiresAt
	};

	await withSessionLock(`user-${user.id}`, () => replaceUserSession(session));
	setSessionCookie(session.id);

	return session;
}

/**
 * Gets the authenticated session for the current request.
 *
 * @returns The active session, or null when the request is unauthenticated.
 */
export async function getSession(): Promise<DashboardSession | null> {
	const sessionId = getCookie(getSessionCookieName());
	if (!sessionId) return null;

	const session = await readSession(sessionId);

	if (!session || session.id !== sessionId || session.expiresAt <= Date.now()) {
		await removeSession(sessionId, session?.user.id);
		deleteSessionCookie();
		return null;
	}

	return session;
}

/**
 * Requires an authenticated session for the current request.
 *
 * @returns The active dashboard session.
 * @throws If the request is unauthenticated or expired.
 */
export async function requireSession(): Promise<DashboardSession> {
	const session = await getSession();
	if (!session) throw new Error("Your dashboard session has expired. Sign in again.");
	return session;
}

/**
 * Refreshes and returns the guilds the current user belongs to.
 *
 * @param session The authenticated dashboard session.
 * @param force Whether to bypass the short-lived guild cache.
 * @returns The authenticated user's Discord guilds.
 */
export async function getSessionGuilds(
	session: DashboardSession,
	force = false
): Promise<DiscordGuild[]> {
	const maximumAge = force ? 15_000 : GuildCacheLifetime;
	const age = Date.now() - session.guildsFetchedAt;
	if (age < maximumAge) return session.guilds;

	// Discord can take seconds to list servers, so a list that's only a little old is used while a
	// new one is fetched. The bot checks permissions itself, and a change asks with `force`.
	if (!force && age < StaleGuildLimit) {
		void refreshSessionGuilds(session, maximumAge).catch((error: unknown) =>
			log.warn(
				{ err: error, userId: session.user.id },
				"Could not refresh the server list."
			)
		);
		return session.guilds;
	}

	return refreshSessionGuilds(session, maximumAge);
}

/**
 * Asks Discord for a session's servers, unless another call in this process already is.
 *
 * @param session The authenticated dashboard session.
 * @param maximumAge How old a stored list may be and still be used.
 * @returns The authenticated user's Discord guilds.
 */
function refreshSessionGuilds(
	session: DashboardSession,
	maximumAge: number
): Promise<DiscordGuild[]> {
	const running = guildRefreshes.get(session.id);
	if (running) return running;

	const refresh = fetchSessionGuilds(session, maximumAge).finally(() =>
		guildRefreshes.delete(session.id)
	);
	guildRefreshes.set(session.id, refresh);
	return refresh;
}

/**
 * Fetches a session's servers from Discord and stores them, holding the session lock.
 *
 * @param session The authenticated dashboard session.
 * @param maximumAge How old a stored list may be and still be used.
 * @returns The authenticated user's Discord guilds.
 */
async function fetchSessionGuilds(
	session: DashboardSession,
	maximumAge: number
): Promise<DiscordGuild[]> {
	await getSessionAccessToken(session);
	return withSessionLock(session.id, async () => {
		const current = await readSession(session.id);
		if (!current) throw new Error("Your dashboard session expired. Sign in again.");
		if (Date.now() - current.guildsFetchedAt >= maximumAge) {
			if (current.guildsRetryAt > Date.now())
				throw new Error(
					"Discord is rate limiting permission checks. Try again shortly."
				);
			try {
				current.guilds = await fetchDiscordGuilds(current.accessToken);
				current.guildsRetryAt = 0;
			} catch (error) {
				const retryAt = getDiscordRetryAt(error);
				if (retryAt) {
					current.guildsRetryAt = retryAt;
					await writeSession(current);
				}
				return endRejectedSession(session, error);
			}
			current.guildsFetchedAt = Date.now();
			await writeSession(current);
		}
		session.guilds = current.guilds;
		session.guildsFetchedAt = current.guildsFetchedAt;
		return current.guilds;
	});
}

/**
 * Asks Discord whether it still accepts a session's sign-in, so a session whose access was taken
 * away can't go on making changes. It asks for the account alone, since listing its servers can
 * take Discord several seconds.
 *
 * @param session The authenticated dashboard session.
 * @throws When Discord no longer accepts the sign-in, or can't be asked.
 */
export async function confirmDiscordAuthorization(session: DashboardSession): Promise<void> {
	const known = confirmedAt.get(session.id);
	if (known !== undefined && Date.now() - known < AuthorizationLifetime) return;

	const token = await getSessionAccessToken(session);
	const user = await fetchDiscordUser(token).catch((error: unknown) => {
		if (getDiscordRetryAt(error))
			throw new Error("Discord is rate limiting permission checks. Try again shortly.");

		return endRejectedSession(session, error);
	});

	if (user.id !== session.user.id)
		throw new Error("Your dashboard session expired. Sign in again.");

	confirmedAt.delete(session.id);
	confirmedAt.set(session.id, Date.now());

	if (confirmedAt.size > MaximumConfirmedSessions)
		confirmedAt.delete(confirmedAt.keys().next().value!);
}

/**
 * Ends a session whose sign-in Discord no longer accepts, so its owner is asked to sign in again
 * instead of seeing the same error on every page. Signing in to the dev panel or the website's
 * erasure form does this, since Discord revokes all of a user's tokens for the app together.
 *
 * @param session The session the failed request was for.
 * @param error Why the request failed.
 * @throws Always: that the session expired, or the same error when it wasn't about the sign-in.
 */
async function endRejectedSession(session: DashboardSession, error: unknown): Promise<never> {
	if (!isDiscordAuthenticationError(error)) throw error;

	await removeSession(session.id, session.user.id);
	throw new Error("Your dashboard session expired. Sign in again.");
}

/**
 * Verifies a state-changing request against its session and origin.
 *
 * @param session The authenticated dashboard session.
 * @param csrfToken The CSRF token supplied by the client.
 * @throws If the token or request origin is invalid.
 */
export function verifyMutation(session: DashboardSession, csrfToken: string): void {
	if (!safelyEqual(session.csrfToken, csrfToken)) {
		throw new Error("The request could not be verified. Reload the dashboard and try again.");
	}

	const origin = getRequestHeader("origin");
	if (origin !== getDashboardEnvironment().origin) {
		throw new Error("The request origin is not allowed.");
	}
}

/** Deletes the current dashboard session and its cookie. */
export async function destroySession(): Promise<DashboardSession | null> {
	const sessionId = getCookie(getSessionCookieName());
	const session = sessionId ? await readSession(sessionId) : null;

	if (sessionId) await removeSession(sessionId, session?.user.id);
	deleteSessionCookie();

	return session;
}

/**
 * Gets a valid Discord bearer token for a session.
 *
 * @param session The dashboard session whose token is required.
 * @returns A valid Discord bearer token.
 */
async function getSessionAccessToken(session: DashboardSession): Promise<string> {
	if (session.tokenExpiresAt > Date.now() + 60_000) return session.accessToken;

	return withSessionLock(session.id, async () => {
		const current = await readSession(session.id);
		if (!current) throw new Error("Your dashboard session has expired. Sign in again.");

		if (current.tokenExpiresAt <= Date.now() + 60_000) {
			const credentials = await refreshDiscordOAuthToken(current.refreshToken).catch(
				(error: unknown) => endRejectedSession(session, error)
			);

			current.accessToken = credentials.accessToken;
			current.refreshToken = credentials.refreshToken;
			current.tokenExpiresAt = credentials.expiresAt;
			await writeSession(current);
		}

		session.accessToken = current.accessToken;
		session.refreshToken = current.refreshToken;
		session.tokenExpiresAt = current.tokenExpiresAt;

		return session.accessToken;
	});
}

/**
 * Stores the opaque session ID in a hardened browser cookie.
 *
 * @param sessionId The session ID to store.
 */
function setSessionCookie(sessionId: string): void {
	const { secureCookies } = getDashboardEnvironment();

	setCookie(getSessionCookieName(), sessionId, {
		httpOnly: true,
		maxAge: SessionLifetime / 1_000,
		path: "/",
		sameSite: "lax",
		secure: secureCookies
	});
}

/** Removes the browser's dashboard session cookie. */
function deleteSessionCookie(): void {
	deleteCookie(getSessionCookieName(), {
		path: "/",
		secure: getDashboardEnvironment().secureCookies
	});
}

/**
 * Gets the environment-appropriate session cookie name.
 *
 * @returns A host-prefixed name for HTTPS or a development-safe local name.
 */
function getSessionCookieName(): string {
	return getDashboardEnvironment().secureCookies
		? ProductionSessionCookieName
		: DevelopmentSessionCookieName;
}

/**
 * Gets the environment-appropriate OAuth state cookie name.
 *
 * @returns A host-prefixed name for HTTPS or a development-safe local name.
 */
function getOAuthStateCookieName(): string {
	return getDashboardEnvironment().secureCookies
		? ProductionOAuthStateCookieName
		: DevelopmentOAuthStateCookieName;
}

/**
 * Creates a URL-safe random token.
 *
 * @returns A 256-bit random token.
 */
function createToken(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * Compares two strings without leaking their matching prefix length.
 *
 * @param left The trusted or untrusted first value.
 * @param right The trusted or untrusted second value.
 * @returns Whether both strings contain identical bytes.
 */
function safelyEqual(left: string, right: string): boolean {
	const leftBuffer = Buffer.from(left);
	const rightBuffer = Buffer.from(right);

	return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
