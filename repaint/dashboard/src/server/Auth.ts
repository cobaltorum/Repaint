import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { DashboardDeveloperMode } from "@repaint/dashboard-contracts";
import { log, getDashboardEnvironment } from "./Environment";
import {
	createDiscordAuthorizationURL,
	exchangeDiscordAuthorizationCode,
	fetchDiscordUser,
	fetchDiscordGuilds,
	guildIconUrl,
	revokeDiscordOAuthToken
} from "./Discord";
import {
	confirmDiscordAuthorization,
	consumeOAuthState,
	createOAuthState,
	createSession,
	destroySession,
	getSession,
	requireSession,
	verifyMutation,
	consumeReturnPath,
	RETURN_PATH_PATTERN,
	writeReturnPath,
	getSessionGuilds
} from "./Session";
import { enforceRateLimit, forgetSessionAccess, getClientIdentity, callBot } from "./Bot";
import type { Server, SignedIn } from "@/lib/Types";

const OAuthRateLimit = { maximum: 10, window: 10 * 60_000 } as const;
const OAuthCallbackRateLimit = { maximum: 20, window: 10 * 60_000 } as const;
const LogoutRateLimit = { maximum: 10, window: 60_000 } as const;

/** Input accepted by the OAuth2 callback operation. */
interface CompleteOAuthInput {
	/** The authorization code issued by Discord. */
	readonly code: string;

	/** The request-bound OAuth2 state returned by Discord. */
	readonly state: string;
}

/** Input accepted by the logout operation. */
interface LogoutInput {
	/** The CSRF token belonging to the active dashboard session. */
	readonly csrfToken: string;
}

/**
 * Creates a request-bound Discord OAuth2 authorization URL.
 */
export const beginDiscordOAuth = createServerFn({ method: "GET" }).handler(
	async (): Promise<string> => {
		await enforceRateLimit("oauth-global", "all", { maximum: 120, window: 60_000 });
		await enforceRateLimit("oauth-start", getClientIdentity(), OAuthRateLimit);
		return createDiscordAuthorizationURL(createOAuthState());
	}
);

/**
 * Completes Discord OAuth2 authentication and creates a dashboard session.
 *
 * @returns Where to go next, or null when the sign-in request is invalid or has expired.
 */
export const completeDiscordOAuth = createServerFn({ method: "GET" })
	.validator(validateCompleteOAuthInput)
	.handler(async ({ data }): Promise<string | null> => {
		await enforceRateLimit("oauth-callback-global", "all", { maximum: 240, window: 60_000 });
		await enforceRateLimit("oauth-callback", getClientIdentity(), OAuthCallbackRateLimit);

		if (!(await consumeOAuthState(data.state))) return null;

		try {
			const credentials = await exchangeDiscordAuthorizationCode(data.code);
			const [user, guilds] = await Promise.all([
				fetchDiscordUser(credentials.accessToken),
				fetchDiscordGuilds(credentials.accessToken)
			]);

			await destroySession();
			await createSession(user, guilds, credentials);
			log.info({ userId: user.id }, "Signed in.");
		} catch (error) {
			log.error({ err: error }, "Discord sign-in failed.");
			throw error;
		}

		return consumeReturnPath();
	});

/**
 * Gets the currently authenticated Discord user, if one exists.
 */
export const getAuthenticatedUser = createServerFn({ method: "GET" }).handler(async () => {
	return (await getSession())?.user ?? null;
});

/**
 * Destroys the active dashboard session and revokes its Discord token.
 */
export const logout = createServerFn({ method: "POST" })
	.validator(validateLogoutInput)
	.handler(async ({ data }): Promise<void> => {
		const session = await requireSession();
		await enforceRateLimit("logout", session.id, LogoutRateLimit);
		verifyMutation(session, data.csrfToken);

		await destroySession();

		try {
			await revokeDiscordOAuthToken(session.accessToken);
		} catch (error) {
			console.error("Failed to revoke the Discord OAuth2 token.", error);
		}
	});

/**
 * Validates the Discord OAuth2 callback input.
 *
 * @param input The untrusted callback input.
 * @returns The validated callback input.
 */
function validateCompleteOAuthInput(input: unknown): CompleteOAuthInput {
	if (!isObject(input)) throw new Error("The Discord sign-in response is invalid.");
	if (typeof input.code !== "string" || !input.code || input.code.length > 512) {
		throw new Error("Discord did not provide an authorization code.");
	}

	if (typeof input.state !== "string" || !input.state || input.state.length > 128) {
		throw new Error("Discord did not return the sign-in state.");
	}

	return {
		code: input.code,
		state: input.state
	};
}

/**
 * Validates the logout operation input.
 *
 * @param input The untrusted logout input.
 * @returns The validated logout input.
 */
function validateLogoutInput(input: unknown): LogoutInput {
	if (!isObject(input) || typeof input.csrfToken !== "string" || input.csrfToken.length > 128) {
		throw new Error("The logout request is invalid.");
	}

	return { csrfToken: input.csrfToken };
}

/**
 * Checks whether a value is a non-array object.
 *
 * @param value The value to inspect.
 * @returns Whether the value can be accessed as a string-keyed object.
 */
function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Remembers the page to come back to after signing in.
 */
export const rememberReturnPath = createServerFn({ method: "POST" })
	.validator(z.string().max(64).regex(RETURN_PATH_PATTERN))
	.handler(({ data }): void => {
		writeReturnPath(data);
	});

/**
 * Turns developer mode on or off. The bot refuses anyone who isn't one of Repaint's developers.
 */
export const changeDeveloperMode = createServerFn({ method: "POST" })
	.validator(z.object({ csrfToken: z.string().max(128), isOn: z.boolean() }))
	.handler(async ({ data }): Promise<void> => {
		const session = await requireSession();

		verifyMutation(session, data.csrfToken);
		await enforceRateLimit("developer-mode", session.id, { maximum: 10, window: 60_000 });
		await confirmDiscordAuthorization(session);
		await callBot("POST /account/developer-mode", {
			actor: session.user.id,
			isOn: data.isOn
		});
		forgetSessionAccess(session.id);
	});

/**
 * Lists the servers the signed-in user can open: those they manage, and those that gave them
 * dashboard access. Repaint's servers come first. Developer mode adds every other server.
 *
 * @returns The user and their servers, or null when nobody is signed in.
 */
export const loadServers = createServerFn({ method: "GET" }).handler(
	async (): Promise<
		| (SignedIn & {
				readonly servers: readonly Server[];
				readonly applicationId: string;
				readonly developerMode: DashboardDeveloperMode;
		  })
		| null
	> => {
		const session = await getSession();
		if (!session) return null;

		await enforceRateLimit("servers", session.id, { maximum: 30, window: 60_000 });

		const guilds = await getSessionGuilds(session).catch(async (error: unknown) => {
			// Discord may have rejected the sign-in, which ends the session.
			if (await getSession()) throw error;
			return null;
		});
		if (!guilds) return null;

		const actor = session.user.id;
		// The list still opens without it, so a bot that can't answer only hides the switch.
		const modeRequest = callBot(
			"POST /account/developer-mode",
			{ actor },
			{ timeout: 2_000 }
		).catch((error: unknown) => {
			log.warn({ err: error }, "Couldn't check developer mode.");
			return { isDeveloper: false, isOn: false };
		});
		const installed = new Map<string, { available: boolean; isFromV1: boolean }>();

		for (let offset = 0; offset < guilds.length; offset += 250) {
			// A bot that can't answer leaves the servers listed as not installed.
			const reply = await callBot("POST /guilds", {
				guildIds: guilds.slice(offset, offset + 250).map(guild => guild.id)
			}).catch((error: unknown) => {
				log.warn({ err: error }, "Couldn't list the bot's servers.");
				return [];
			});

			for (const guild of reply) installed.set(guild.id, guild);
		}

		const servers: Server[] = [];

		for (let offset = 0; offset < guilds.length; offset += 20) {
			const batch = await Promise.all(
				guilds.slice(offset, offset + 20).map(async (guild): Promise<Server | null> => {
					const available = installed.get(guild.id)?.available === true;
					let canEditSettings = guild.manageable;

					if (!guild.manageable) {
						if (!available) return null;

						const access = await callBot(
							"GET /guilds/:guildId/access",
							{ guildId: guild.id, actor, grantsOnly: true },
							{ timeout: 2_000 }
						).catch((error: unknown) => {
							log.warn(
								{ err: error, guildId: guild.id },
								"Couldn't check access."
							);
							return null;
						});

						// Developer mode opens it below, apart from the user's own servers.
						if (!access?.canModerate) return null;
						canEditSettings = access.allowed;
					}

					return {
						id: guild.id,
						name: guild.name,
						iconUrl: guild.iconUrl,
						installed: installed.has(guild.id),
						available,
						canEditSettings,
						isFromV1: installed.get(guild.id)?.isFromV1 ?? false,
						isDeveloperOnly: false
					};
				})
			);

			servers.push(...batch.filter(server => server !== null));
		}

		const developerMode = await modeRequest;

		if (developerMode.isOn) {
			const listed = new Set(servers.map(server => server.id));
			const guilds = await callBot("GET /account/developer-guilds", { actor }).catch(
				(error: unknown) => {
					log.warn(
						{ err: error },
						"Couldn't list the bot's servers for developer mode."
					);
					return [];
				}
			);

			for (const { id, name, icon, available } of guilds)
				if (!listed.has(id))
					servers.push({
						id,
						name,
						iconUrl: guildIconUrl(id, icon),
						installed: true,
						available,
						canEditSettings: true,
						isFromV1: false,
						isDeveloperOnly: true
					});
		}

		servers.sort(
			(left, right) =>
				Number(right.installed) - Number(left.installed) ||
				left.name.localeCompare(right.name)
		);

		return {
			user: session.user,
			csrfToken: session.csrfToken,
			servers,
			applicationId: getDashboardEnvironment().clientId,
			developerMode
		};
	}
);
