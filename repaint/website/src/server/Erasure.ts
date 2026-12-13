import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { deleteCookie, getCookie, setCookie } from "@tanstack/react-start/server";
import { z } from "zod";

import postgres from "postgres";

/** How long the law gives to answer, in milliseconds. */
const DEADLINE_MS = 30 * 24 * 60 * 60_000;

/** How long someone has to send the form after signing in, in seconds. */
const IDENTITY_SECONDS = 15 * 60;

const DISCORD_API = "https://discord.com/api/v10";

/** What the erasure form needs from the environment. */
interface ErasureSettings {
	readonly clientId: string;
	readonly clientSecret: string;
	readonly redirectUri: string;
	/** Signs the cookie saying who signed in. */
	readonly secret: string;
	/**
	 * A database login that can only add and read erasure requests, nothing else, since the
	 * website is public.
	 */
	readonly databaseUrl: string;
	readonly isSecure: boolean;
}

/** Who signed in with Discord to send a request. */
export interface ErasureIdentity {
	readonly id: string;
	readonly username: string;
}

let connection: postgres.Sql | null = null;

/**
 * Reads the form's settings. Without all of them the form is off, and the page says to email.
 *
 * @returns The settings, or null when the form isn't set up.
 */
export function erasureSettings(): ErasureSettings | null {
	const clientId = process.env.DISCORD_CLIENT_ID?.trim();
	const clientSecret = process.env.DISCORD_CLIENT_SECRET?.trim();
	const secret = process.env.WEBSITE_ERASURE_SECRET?.trim();
	const databaseUrl = process.env.WEBSITE_DATABASE_URL?.trim();
	const origin = (process.env.WEBSITE_ORIGIN ?? "https://repaint.mt").replace(/\/+$/, "");

	if (!clientId || !clientSecret || !secret || !databaseUrl) return null;
	if (Buffer.byteLength(secret) < 32)
		throw new Error("WEBSITE_ERASURE_SECRET must be at least 32 bytes.");

	return {
		clientId,
		clientSecret,
		redirectUri: `${origin}/erasure/callback`,
		secret,
		databaseUrl,
		isSecure: origin.startsWith("https://")
	};
}

/**
 * Names a cookie, with the __Host- prefix over HTTPS.
 *
 * @param settings The form's settings.
 * @param name The cookie.
 * @returns Its full name.
 */
function cookieName(settings: ErasureSettings, name: string): string {
	return settings.isSecure ? `__Host-repaint_erasure_${name}` : `repaint_erasure_${name}`;
}

/**
 * Starts the Discord sign-in, with a state cookie to check on the way back.
 *
 * @param settings The form's settings.
 * @returns Discord's authorization page.
 */
export function beginSignIn(settings: ErasureSettings): string {
	const state = randomBytes(32).toString("base64url");

	setCookie(cookieName(settings, "state"), state, {
		httpOnly: true,
		secure: settings.isSecure,
		sameSite: "lax",
		path: "/",
		maxAge: 600
	});

	const url = new URL("https://discord.com/oauth2/authorize");
	url.searchParams.set("client_id", settings.clientId);
	url.searchParams.set("redirect_uri", settings.redirectUri);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("scope", "identify");
	url.searchParams.set("state", state);

	return url.toString();
}

/**
 * Finishes the Discord sign-in: checks the state, reads who signed in, revokes the token, and
 * remembers them in a signed cookie for the form.
 *
 * @param settings The form's settings.
 * @param code Discord's authorization code.
 * @param state The state Discord sent back.
 * @returns Who signed in, or null when the sign-in can't be trusted.
 */
export async function finishSignIn(
	settings: ErasureSettings,
	code: string,
	state: string
): Promise<ErasureIdentity | null> {
	const expected = getCookie(cookieName(settings, "state"));
	// A __Host- cookie must be Secure even when it's deleted.
	deleteCookie(cookieName(settings, "state"), { path: "/", secure: settings.isSecure });

	if (!expected || !isSame(expected, state)) return null;

	const token = await exchangeCode(settings, code);
	const identity = await fetchIdentity(token).finally(() => revokeToken(settings, token));
	const expires = Math.floor(Date.now() / 1_000) + IDENTITY_SECONDS;
	const payload = Buffer.from(JSON.stringify({ ...identity, expires })).toString("base64url");

	setCookie(cookieName(settings, "identity"), `${payload}.${sign(settings, payload)}`, {
		httpOnly: true,
		secure: settings.isSecure,
		sameSite: "strict",
		path: "/",
		maxAge: IDENTITY_SECONDS
	});

	return identity;
}

/**
 * Reads who signed in from the signed cookie.
 *
 * @param settings The form's settings.
 * @returns Who signed in, or null when the cookie is missing, forged or expired.
 */
export function readIdentity(settings: ErasureSettings): ErasureIdentity | null {
	const cookie = getCookie(cookieName(settings, "identity"));
	if (!cookie || cookie.length > 1_024) return null;

	const [payload, signature] = cookie.split(".");
	if (!payload || !signature || !isSame(signature, sign(settings, payload))) return null;

	const parsed = z
		.object({
			id: z.string().regex(/^\d{17,20}$/),
			username: z.string().max(64),
			expires: z.number().int()
		})
		.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString()));

	if (!parsed.success || parsed.data.expires < Date.now() / 1_000) return null;

	return { id: parsed.data.id, username: parsed.data.username };
}

/**
 * Forgets who signed in, once the request is sent.
 *
 * @param settings The form's settings.
 */
export function forgetIdentity(settings: ErasureSettings): void {
	deleteCookie(cookieName(settings, "identity"), { path: "/", secure: settings.isSecure });
}

/**
 * Stores an erasure request, unless the person already has one waiting.
 *
 * @param settings The form's settings.
 * @param identity Who's asking.
 * @param note What they wrote.
 * @returns Whether it was stored; false means one is already waiting.
 */
export async function storeRequest(
	settings: ErasureSettings,
	identity: ErasureIdentity,
	note: string
): Promise<boolean> {
	connection ??= postgres(settings.databaseUrl, { max: 2 });

	const now = new Date();
	// The check covers the usual case. The unique index on each person's waiting request turns two
	// that arrive at once into a conflict, which is skipped. Naming no conflict target keeps this
	// working on a database the index's migration hasn't reached yet.
	const rows = await connection`
		INSERT INTO "ErasureRequest" (user_id, username, note, status, created_at, due_at)
		SELECT ${identity.id}, ${identity.username}, ${note || null}, 'Pending', ${now}, ${new Date(now.getTime() + DEADLINE_MS)}
		WHERE NOT EXISTS (
			SELECT 1 FROM "ErasureRequest" WHERE user_id = ${identity.id} AND status = 'Pending'
		)
		ON CONFLICT DO NOTHING
		RETURNING id
	`;

	return rows.length > 0;
}

/**
 * Signs a value with the form's secret.
 *
 * @param settings The form's settings.
 * @param value The value.
 * @returns The signature.
 */
function sign(settings: ErasureSettings, value: string): string {
	return createHmac("sha256", settings.secret).update(value).digest("base64url");
}

/**
 * Compares two strings in constant time.
 *
 * @param left One.
 * @param right The other.
 * @returns Whether they match.
 */
function isSame(left: string, right: string): boolean {
	const a = Buffer.from(left);
	const b = Buffer.from(right);

	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Exchanges Discord's authorization code for an access token.
 *
 * @param settings The form's settings.
 * @param code The code.
 * @returns The access token.
 * @throws Error When Discord refuses it.
 */
async function exchangeCode(settings: ErasureSettings, code: string): Promise<string> {
	const response = await fetch(`${DISCORD_API}/oauth2/token`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: settings.redirectUri,
			client_id: settings.clientId,
			client_secret: settings.clientSecret
		})
	});

	if (!response.ok) throw new Error(`Discord refused the sign-in (${response.status}).`);

	return z.object({ access_token: z.string().min(1) }).parse(await response.json()).access_token;
}

/**
 * Reads who an access token belongs to.
 *
 * @param token The access token.
 * @returns Who it is.
 */
async function fetchIdentity(token: string): Promise<ErasureIdentity> {
	const response = await fetch(`${DISCORD_API}/users/@me`, {
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { Authorization: `Bearer ${token}` }
	});

	if (!response.ok) throw new Error(`Discord couldn't say who signed in (${response.status}).`);

	return z
		.object({ id: z.string().regex(/^\d{17,20}$/), username: z.string().max(64) })
		.parse(await response.json());
}

/**
 * Revokes an access token, since it's never needed again. A failure is ignored.
 *
 * @param settings The form's settings.
 * @param token The access token.
 * @returns A promise that resolves once it's revoked or failed.
 */
async function revokeToken(settings: ErasureSettings, token: string): Promise<void> {
	await fetch(`${DISCORD_API}/oauth2/token/revoke`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			token,
			token_type_hint: "access_token",
			client_id: settings.clientId,
			client_secret: settings.clientSecret
		})
	}).catch(() => null);
}
