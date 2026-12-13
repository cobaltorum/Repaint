import { randomBytes } from "node:crypto";
import { createServerFn } from "@tanstack/react-start";
import { deleteCookie, getCookie, setCookie } from "@tanstack/react-start/server";
import { z } from "zod";

import { audit } from "./Database";
import { getPanelEnvironment, log } from "./Environment";
import {
	STATE_LIFETIME_SECONDS,
	callerIp,
	checkCode,
	cookieName,
	endSession,
	exchangeCode,
	fetchUser,
	isSame,
	rateLimit,
	readSession,
	requireDeveloper,
	revokeToken,
	saveSession,
	type PanelSession,
	type Signed
} from "./Session";

/**
 * Starts signing in: makes the OAuth state and returns Discord's authorization page.
 */
export const beginSignIn = createServerFn({ method: "GET" }).handler(async (): Promise<string> => {
	const environment = getPanelEnvironment();

	await rateLimit("sign-in", callerIp() ?? "unknown", 20, 10 * 60_000);

	const state = randomBytes(32).toString("base64url");

	// Lax, not Strict: Discord sends the browser back from its own site.
	setCookie(cookieName("state"), state, {
		httpOnly: true,
		secure: !environment.isLocal,
		sameSite: "lax",
		path: "/",
		maxAge: STATE_LIFETIME_SECONDS
	});

	const url = new URL("https://discord.com/oauth2/authorize");
	url.searchParams.set("client_id", environment.clientId);
	url.searchParams.set("redirect_uri", environment.redirectUri);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("scope", "identify");
	url.searchParams.set("state", state);
	url.searchParams.set("prompt", "consent");

	return url.toString();
});

/**
 * Finishes the Discord step: checks the state, reads who signed in, and starts a session waiting
 * for their code. Anyone who isn't a developer gets no session.
 *
 * @returns "code" when the code step is next, "refused" for someone who isn't a developer, or
 * "expired" when the sign-in can't be trusted.
 */
export const finishDiscordSignIn = createServerFn({ method: "POST" })
	.validator(z.object({ code: z.string().min(1).max(512), state: z.string().min(1).max(128) }))
	.handler(({ data }) =>
		finishSignIn(data).catch((error: unknown) => {
			// The browser only says the sign-in didn't finish, so the reason is kept here.
			log.warn({ reason: String(error) }, "A Discord sign-in failed.");
			throw error;
		})
	);

/**
 * Does the work of finishing the Discord step.
 *
 * @param data Discord's code and the sign-in's state.
 * @returns What comes next, as {@link finishDiscordSignIn} describes.
 */
async function finishSignIn(data: {
	readonly code: string;
	readonly state: string;
}): Promise<"code" | "refused" | "expired"> {
	const environment = getPanelEnvironment();
	const ip = callerIp();

	await rateLimit("callback", ip ?? "unknown", 20, 10 * 60_000);

	const expected = getCookie(cookieName("state"));
	// A __Host- cookie must be Secure even when it's deleted.
	deleteCookie(cookieName("state"), { path: "/", secure: !environment.isLocal });

	if (!expected || !isSame(expected, data.state)) return "expired";

	const token = await exchangeCode(data.code);
	const user = await fetchUser(token).finally(() => revokeToken(token));

	if (!environment.developers.has(user.id)) {
		await audit(
			{ id: null, name: user.username },
			"sign_in.refused",
			`${user.username} (${user.id}) isn't a developer.`,
			ip
		);
		return "refused";
	}

	// A fresh session replaces any old one, so a stolen cookie from before is worthless.
	const previous = await readSession();
	if (previous) await endSession(previous);

	const session: PanelSession = {
		id: randomBytes(32).toString("base64url"),
		csrfToken: randomBytes(32).toString("base64url"),
		user,
		stage: "code",
		canWrite: false,
		createdAt: Date.now()
	};

	await saveSession(session);
	setCookie(cookieName("session"), session.id, {
		httpOnly: true,
		secure: !environment.isLocal,
		sameSite: "strict",
		path: "/"
	});

	return "code";
}

/**
 * Finishes signing in with the authenticator code.
 *
 * @returns Whether the code was right.
 */
export const enterSignInCode = createServerFn({ method: "POST" })
	.validator(z.object({ code: z.string().regex(/^\d{6}$/) }))
	.handler(async ({ data }): Promise<boolean> => {
		const session = await readSession();
		if (!session || session.stage !== "code") throw new Error("Sign in again.");

		if (!(await checkCode(session, data.code))) return false;

		await saveSession({ ...session, stage: "ready" });
		await audit(
			{ id: session.user.id, name: session.user.username },
			"sign_in",
			"Signed in.",
			callerIp()
		);

		return true;
	});

/**
 * Unlocks writing for the rest of the session with another code.
 *
 * @returns Whether the code was right.
 */
export const unlockWriting = createServerFn({ method: "POST" })
	.validator(z.object({ code: z.string().regex(/^\d{6}$/), csrfToken: z.string().max(64) }))
	.handler(async ({ data }): Promise<boolean> => {
		const session = await requireDeveloper(data.csrfToken);

		if (session.canWrite) return true;
		if (!(await checkCode(session, data.code))) return false;

		await saveSession({ ...session, canWrite: true });
		await audit(
			{ id: session.user.id, name: session.user.username },
			"writing.unlocked",
			"Unlocked writing for this session.",
			callerIp()
		);

		return true;
	});

/**
 * Gets who's signed in, for the layout.
 *
 * @returns The developer, or null when nobody is fully signed in.
 */
export const getSigned = createServerFn({ method: "GET" }).handler(
	async (): Promise<Signed | null> => {
		const session = await readSession();
		if (!session || session.stage !== "ready") return null;

		return { user: session.user, csrfToken: session.csrfToken, canWrite: session.canWrite };
	}
);

/**
 * Gets which sign-in step the browser is on, for the code page.
 *
 * @returns "code" while a code is awaited, "ready" when signed in, or null.
 */
export const getStage = createServerFn({ method: "GET" }).handler(
	async (): Promise<"code" | "ready" | null> => (await readSession())?.stage ?? null
);

/**
 * Signs out.
 */
export const signOut = createServerFn({ method: "POST" })
	.validator(z.object({ csrfToken: z.string().max(64) }))
	.handler(async ({ data }): Promise<void> => {
		const session = await requireDeveloper(data.csrfToken);

		await endSession(session);
		await audit(
			{ id: session.user.id, name: session.user.username },
			"sign_out",
			"Signed out.",
			callerIp()
		);
	});
