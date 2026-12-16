import { createHash, timingSafeEqual } from "node:crypto";
import {
	deleteCookie,
	getCookie,
	getRequestHeader,
	getRequestIP
} from "@tanstack/react-start/server";
import { z } from "zod";

import { audit } from "./Database";
import { getPanelEnvironment, log } from "./Environment";
import { verifyCode } from "./Totp";

import Redis from "ioredis";

/** The longest a session lasts, however active, in milliseconds. */
const SESSION_LIFETIME_MS = 8 * 60 * 60_000;

/** How long a session lasts without a request, in milliseconds. */
const SESSION_IDLE_MS = 30 * 60_000;

/** How long someone has to enter their code after Discord, in milliseconds. */
const CODE_STAGE_MS = 5 * 60_000;

/** How long the OAuth state lives, in seconds. */
export const STATE_LIFETIME_SECONDS = 600;

/** Wrong codes allowed per developer before they must wait. */
const CODE_ATTEMPTS = { maximum: 5, windowMs: 15 * 60_000 } as const;

const DISCORD_API = "https://discord.com/api/v10";

/** A signed-in session's state. */
export interface PanelSession {
	readonly id: string;
	readonly csrfToken: string;
	readonly user: {
		readonly id: string;
		readonly username: string;
		readonly avatarUrl: string | null;
	};
	/** "code" until the authenticator code is entered, then "ready". */
	readonly stage: "code" | "ready";
	/** Whether a code was entered for writing this session. */
	readonly canWrite: boolean;
	readonly createdAt: number;
}

/** What the browser is told about the signed-in developer. */
export interface Signed {
	readonly user: PanelSession["user"];
	readonly csrfToken: string;
	readonly canWrite: boolean;
}

const SessionSchema = z.object({
	id: z.string().min(40).max(64),
	csrfToken: z.string().min(40).max(64),
	user: z.object({
		id: z.string().regex(/^\d{17,20}$/),
		username: z.string().max(64),
		avatarUrl: z.string().url().nullable()
	}),
	stage: z.enum(["code", "ready"]),
	canWrite: z.boolean(),
	createdAt: z.number().int().positive()
});

/** Counts a request against a limit, setting the window on the first. */
const RATE_LIMIT_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
return count
`;

/** Records a code's step only if it's later than the last one used, so no code works twice. */
const USE_STEP_SCRIPT = `
local last = tonumber(redis.call("GET", KEYS[1]) or "-1")
if tonumber(ARGV[1]) <= last then return 0 end
redis.call("SET", KEYS[1], ARGV[1], "PX", 600000)
return 1
`;

let redis: Redis | null = null;

/**
 * Gets the Redis connection, with every key under the panel's own prefix.
 *
 * @returns The connection.
 */
function getRedis(): Redis {
	redis ??= new Redis(getPanelEnvironment().redisUrl, {
		keyPrefix: "devpanel:",
		maxRetriesPerRequest: 2
	});

	return redis;
}

/**
 * Gets a cookie's name, with the __Host- prefix outside local development so it can only be set
 * by this exact origin, over HTTPS.
 *
 * @param name The cookie.
 * @returns Its full name.
 */
export function cookieName(name: string): string {
	return getPanelEnvironment().isLocal ? `repaint_dev_${name}` : `__Host-repaint_dev_${name}`;
}

/**
 * Gets the caller's address, for the audit log.
 *
 * @returns The address, or null when it can't be read.
 */
export function callerIp(): string | null {
	const { addressHeader, trustProxy } = getPanelEnvironment();
	const address = addressHeader && getRequestHeader(addressHeader);

	return address || (getRequestIP({ xForwardedFor: trustProxy }) ?? null);
}

/**
 * Counts a request against a limit.
 *
 * @param bucket What's limited.
 * @param identity Who's limited.
 * @param maximum How many are allowed in the window.
 * @param windowMs The window, in milliseconds.
 * @throws Error When the limit is passed.
 */
export async function rateLimit(
	bucket: string,
	identity: string,
	maximum: number,
	windowMs: number
): Promise<void> {
	const key = `rate:${bucket}:${hash(identity)}`;
	const count = Number(await getRedis().eval(RATE_LIMIT_SCRIPT, 1, key, String(windowMs)));

	if (count > maximum) throw new Error("Too many attempts. Wait a few minutes and try again.");
}

/**
 * Hashes a value, so Redis never holds a cookie or an address as it is.
 *
 * @param value The value.
 * @returns Its SHA-256, in hex.
 */
function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * Compares two secrets in constant time.
 *
 * @param left One.
 * @param right The other.
 * @returns Whether they match.
 */
export function isSame(left: string, right: string): boolean {
	const a = Buffer.from(left);
	const b = Buffer.from(right);

	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reads the session from its cookie, ending it if it's too old.
 *
 * @returns The session, or null when there's none.
 */
export async function readSession(): Promise<PanelSession | null> {
	const id = getCookie(cookieName("session"));
	if (!id || id.length > 64) return null;

	const stored = await getRedis().get(`session:${hash(id)}`);
	if (!stored) return null;

	const parsed = SessionSchema.safeParse(JSON.parse(stored));
	if (!parsed.success || !isSame(parsed.data.id, id)) return null;

	const session = parsed.data;
	const age = Date.now() - session.createdAt;

	if (age > SESSION_LIFETIME_MS || (session.stage === "code" && age > CODE_STAGE_MS)) {
		await endSession(session);
		return null;
	}

	// Each request keeps the session alive for another idle period, up to its lifetime.
	await getRedis().pexpire(
		`session:${hash(id)}`,
		Math.min(SESSION_IDLE_MS, SESSION_LIFETIME_MS - age)
	);

	return session;
}

/**
 * Saves a session, for as long as it may still idle.
 *
 * @param session The session.
 * @returns A promise that resolves once it's saved.
 */
export async function saveSession(session: PanelSession): Promise<void> {
	const remaining = SESSION_LIFETIME_MS - (Date.now() - session.createdAt);

	await getRedis().set(
		`session:${hash(session.id)}`,
		JSON.stringify(session),
		"PX",
		Math.max(1, Math.min(SESSION_IDLE_MS, remaining))
	);
}

/**
 * Ends a session and clears its cookie.
 *
 * @param session The session.
 * @returns A promise that resolves once it's ended.
 */
export async function endSession(session: PanelSession): Promise<void> {
	await getRedis().del(`session:${hash(session.id)}`);
	// A __Host- cookie must be Secure even when it's deleted.
	deleteCookie(cookieName("session"), { path: "/", secure: !getPanelEnvironment().isLocal });
}

/**
 * Gets the signed-in developer's session, past the code step. Every tool calls this first.
 *
 * Signing in takes two steps: Discord OAuth proves who someone is, and only the developers
 * listed in the environment get past it; then a code from their authenticator app finishes it.
 * The first write of each session asks for a code again. Sessions live in Redis, keyed by a hash
 * of the cookie, and carry nothing from Discord: its token is revoked as soon as the user is read.
 *
 * @param csrfToken The session's CSRF token, required for anything that changes something.
 * @returns The session.
 * @throws Error When nobody is fully signed in, or the token doesn't match.
 */
export async function requireDeveloper(csrfToken?: string): Promise<PanelSession> {
	const session = await readSession();

	if (!session || session.stage !== "ready") throw new Error("Sign in again.");

	// Removed from the environment means signed out, at the next request.
	if (!getPanelEnvironment().developers.has(session.user.id)) {
		await endSession(session);
		throw new Error("Sign in again.");
	}

	if (csrfToken !== undefined && !isSame(csrfToken, session.csrfToken))
		throw new Error("The request couldn't be verified. Reload the page.");

	return session;
}

/**
 * Checks that the session may write, which takes one more code per session.
 *
 * @param session The session.
 * @throws Error When no code was entered for writing yet.
 */
export function requireWriting(session: PanelSession): void {
	if (!session.canWrite) throw new Error("Enter a code to make changes.");
}

/**
 * Checks an authenticator code for the signed-in developer, once per code.
 *
 * @param session The session.
 * @param code The code entered.
 * @returns Whether it's right.
 * @throws Error After too many wrong codes, which ends the session.
 */
export async function checkCode(session: PanelSession, code: string): Promise<boolean> {
	const secret = getPanelEnvironment().developers.get(session.user.id);
	if (!secret) return false;

	const step = verifyCode(secret, code, Date.now());

	if (step !== null) {
		const isFresh = await getRedis().eval(
			USE_STEP_SCRIPT,
			1,
			`totp:${session.user.id}`,
			String(step)
		);

		if (isFresh === 1) return true;
	}

	await audit(
		{ id: session.user.id, name: session.user.username },
		"code.failed",
		`A wrong or reused code during ${session.stage === "code" ? "sign-in" : "unlocking writes"}.`,
		callerIp()
	);

	try {
		await rateLimit("code", session.user.id, CODE_ATTEMPTS.maximum, CODE_ATTEMPTS.windowMs);
	} catch (error) {
		await endSession(session);
		throw error;
	}

	return false;
}

/**
 * Exchanges Discord's authorization code for an access token.
 *
 * @param code The code.
 * @returns The access token.
 * @throws Error When Discord refuses it.
 */
export async function exchangeCode(code: string): Promise<string> {
	const environment = getPanelEnvironment();
	const response = await fetch(`${DISCORD_API}/oauth2/token`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: environment.redirectUri,
			client_id: environment.clientId,
			client_secret: environment.clientSecret
		})
	});

	if (!response.ok) {
		// Discord's error code, such as invalid_grant, says why without holding anything secret.
		const reason = await response
			.json()
			.then(body => z.object({ error: z.string().max(100) }).parse(body).error)
			.catch(() => "no reason given");

		throw new Error(`Discord refused the sign-in (${response.status} ${reason}).`);
	}

	const body = z.object({ access_token: z.string().min(1) }).parse(await response.json());

	return body.access_token;
}

/**
 * Reads the user an access token belongs to.
 *
 * @param token The access token.
 * @returns The user.
 */
export async function fetchUser(token: string): Promise<PanelSession["user"]> {
	const response = await fetch(`${DISCORD_API}/users/@me`, {
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { Authorization: `Bearer ${token}` }
	});

	if (!response.ok) throw new Error(`Discord couldn't say who signed in (${response.status}).`);

	const user = z
		.object({
			id: z.string().regex(/^\d{17,20}$/),
			username: z.string().max(64),
			avatar: z.string().regex(/^\w+$/).nullable()
		})
		.parse(await response.json());

	return {
		id: user.id,
		username: user.username,
		avatarUrl: user.avatar
			? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.webp?size=64`
			: null
	};
}

/**
 * Revokes an access token, since the panel never needs it again. A failure is only logged.
 *
 * @param token The access token.
 * @returns A promise that resolves once it's revoked or failed.
 */
export async function revokeToken(token: string): Promise<void> {
	const environment = getPanelEnvironment();

	await fetch(`${DISCORD_API}/oauth2/token/revoke`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			token,
			token_type_hint: "access_token",
			client_id: environment.clientId,
			client_secret: environment.clientSecret
		})
	}).catch((error: unknown) => {
		log.warn({ err: error }, "Couldn't revoke a Discord token.");
	});
}
