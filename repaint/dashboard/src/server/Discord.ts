import { getDashboardEnvironment, log } from "./Environment";

const DiscordAPIURL = "https://discord.com/api/v10";
const DiscordAuthorizationURL = "https://discord.com/oauth2/authorize";
const DiscordRequestTimeout = 10_000;
const MaximumGuildPages = 10;

/** A failed request to Discord's API or OAuth2 endpoints. */
class DiscordRequestError extends Error {
	/** The HTTP status returned by Discord. */
	public readonly status: number;

	/**
	 * Whether the failure proves that the current credentials are no longer valid.
	 */
	public readonly authenticationFailure: boolean;

	/**
	 * The next permitted request time after a Discord rate limit.
	 */
	public retryAt = 0;

	/**
	 * Creates an error for an unsuccessful Discord response.
	 *
	 * @param message The failure description.
	 * @param status The HTTP status returned by Discord.
	 * @param authenticationFailure Whether the current credentials are no longer valid.
	 */
	public constructor(message: string, status: number, authenticationFailure: boolean) {
		super(message);
		this.name = "DiscordRequestError";
		this.status = status;
		this.authenticationFailure = authenticationFailure;
	}
}

/** OAuth2 credentials issued by Discord. */
export interface DiscordOAuthCredentials {
	/**
	 * The bearer token used to call Discord on the user's behalf.
	 */
	readonly accessToken: string;

	/** The token used to renew the bearer token. */
	readonly refreshToken: string;

	/** The time at which the access token expires. */
	readonly expiresAt: number;
}

/** The authenticated Discord user displayed by the editor. */
export interface DiscordUser {
	/** The user's Discord ID. */
	readonly id: string;

	/** The user's unique Discord username. */
	readonly username: string;

	/** The user's global display name. */
	readonly displayName: string;

	/** The user's avatar URL. */
	readonly avatarUrl: string | null;
}

/** A Discord guild the authenticated user belongs to. */
export interface DiscordGuild {
	/** Whether Discord grants the member owner, Administrator, or Manage Server access. */
	readonly manageable: boolean;

	/** The guild's Discord ID. */
	readonly id: string;

	/** The guild's display name. */
	readonly name: string;

	/** The guild's icon URL. */
	readonly iconUrl: string | null;
}

/**
 * Checks whether a Discord request failure proves that the dashboard session must be replaced.
 *
 * @param error The thrown request failure.
 * @returns Whether the current Discord credentials are no longer valid.
 */
export function isDiscordAuthenticationError(error: unknown): boolean {
	return error instanceof DiscordRequestError && error.authenticationFailure;
}

/** The raw Discord user response used by the OAuth flow. */
interface DiscordUserResponse {
	/** The user's Discord ID. */
	readonly id: string;

	/** The user's unique Discord username. */
	readonly username: string;

	/** The user's global display name. */
	readonly global_name: string | null;

	/** The user's avatar hash. */
	readonly avatar: string | null;
}

/**
 * The raw partial guild returned for the current OAuth user.
 */
interface DiscordGuildResponse {
	/** The guild's Discord ID. */
	readonly id: string;

	/** The guild's display name. */
	readonly name: string;

	/** The guild's icon hash. */
	readonly icon: string | null;

	/** Whether the current user owns the guild. */
	readonly owner: boolean;

	/** The current user's guild-level permission bitfield. */
	readonly permissions: string;
}

/** The raw OAuth2 token response returned by Discord. */
interface DiscordTokenResponse {
	/** The issued bearer token. */
	readonly access_token: string;

	/** The issued refresh token. */
	readonly refresh_token: string;

	/** The bearer token lifetime in seconds. */
	readonly expires_in: number;
}

/**
 * Lets a sign-in set who may use an app's commands, where the member could do so themselves.
 */
export const COMMAND_PERMISSIONS_SCOPE = "applications.commands.permissions.update";

/**
 * Creates the Discord OAuth2 authorization URL.
 *
 * @param state The request-bound OAuth2 state token.
 * @param scope What to ask the member for.
 * @returns The Discord authorization URL.
 */
export function createDiscordAuthorizationURL(state: string, scope = "identify guilds"): string {
	const environment = getDashboardEnvironment();
	const url = new URL(DiscordAuthorizationURL);

	url.searchParams.set("client_id", environment.clientId);
	url.searchParams.set("redirect_uri", environment.redirectUri);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("scope", scope);
	url.searchParams.set("state", state);

	return url.toString();
}

/**
 * Exchanges a Discord authorization code for OAuth2 credentials.
 *
 * @param code The single-use authorization code.
 * @returns The issued OAuth2 credentials.
 */
export async function exchangeDiscordAuthorizationCode(
	code: string
): Promise<DiscordOAuthCredentials> {
	const environment = getDashboardEnvironment();

	return requestDiscordToken(
		new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: environment.redirectUri
		})
	);
}

/**
 * Refreshes expired Discord OAuth2 credentials.
 *
 * @param refreshToken The refresh token issued by Discord.
 * @returns The refreshed OAuth2 credentials.
 */
export async function refreshDiscordOAuthToken(
	refreshToken: string
): Promise<DiscordOAuthCredentials> {
	return requestDiscordToken(
		new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken
		})
	);
}

/**
 * Revokes a Discord OAuth2 access token.
 *
 * @param accessToken The token to revoke.
 */
export async function revokeDiscordOAuthToken(accessToken: string): Promise<void> {
	const environment = getDashboardEnvironment();
	const response = await fetch(`${DiscordAPIURL}/oauth2/token/revoke`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(DiscordRequestTimeout),
		headers: {
			Authorization: createClientAuthorization(),
			"Content-Type": "application/x-www-form-urlencoded"
		},
		body: new URLSearchParams({
			token: accessToken,
			token_type_hint: "access_token",
			client_id: environment.clientId,
			client_secret: environment.clientSecret
		})
	});

	if (!response.ok) throw new Error(`Discord token revocation failed with ${response.status}.`);
}

/**
 * Fetches the user authenticated by a Discord bearer token.
 *
 * @param accessToken The Discord bearer token.
 * @returns The normalized Discord user.
 */
export async function fetchDiscordUser(accessToken: string): Promise<DiscordUser> {
	const data = await requestDiscord<unknown>("/users/@me", accessToken);
	const user = parseDiscordUser(data);

	return {
		id: user.id,
		username: user.username,
		displayName: user.global_name ?? user.username,
		avatarUrl: user.avatar
			? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.webp?size=64`
			: null
	};
}

/**
 * Fetches every guild the authenticated user belongs to.
 *
 * @param accessToken The Discord bearer token.
 * @returns The joined guilds sorted by name.
 */
export async function fetchDiscordGuilds(accessToken: string): Promise<DiscordGuild[]> {
	const guilds: DiscordGuild[] = [];
	let after: string | null = null;
	const signal = AbortSignal.timeout(DiscordRequestTimeout);

	for (let pageNumber = 0; pageNumber < MaximumGuildPages; pageNumber++) {
		const query = new URLSearchParams({ limit: "200" });
		if (after) query.set("after", after);

		const data = await requestDiscord<unknown>(
			`/users/@me/guilds?${query}`,
			accessToken,
			signal
		);
		const page = parseDiscordGuilds(data);

		for (const guild of page) {
			guilds.push({
				manageable: canManageGuild(guild),
				id: guild.id,
				name: guild.name,
				iconUrl: guildIconUrl(guild.id, guild.icon)
			});
		}

		if (page.length < 200) break;

		const nextAfter = page.at(-1)!.id;
		if (nextAfter === after) throw new Error("Discord guild pagination did not advance.");
		after = nextAfter;

		if (pageNumber === MaximumGuildPages - 1) {
			throw new Error("Discord returned more guilds than the dashboard can safely load.");
		}
	}

	return guilds.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Replaces who may use one of Repaint's commands in a server. Discord takes this only from a
 * member's own sign-in, never from the bot.
 *
 * @param accessToken A bearer token with {@link COMMAND_PERMISSIONS_SCOPE}.
 * @param guildId The server.
 * @param command The command and its permissions.
 * @returns Why Discord refused, in words for the member, or null when they're set.
 */
export async function setCommandPermissions(
	accessToken: string,
	guildId: string,
	command: {
		readonly id: string;
		readonly name: string;
		readonly permissions: readonly {
			readonly id: string;
			readonly type: number;
			readonly permission: boolean;
		}[];
	}
): Promise<string | null> {
	const { clientId } = getDashboardEnvironment();
	const response = await fetch(
		`${DiscordAPIURL}/applications/${clientId}/guilds/${guildId}/commands/${command.id}/permissions`,
		{
			method: "PUT",
			redirect: "error",
			signal: AbortSignal.timeout(DiscordRequestTimeout),
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json"
			},
			body: JSON.stringify({ permissions: command.permissions })
		}
	);

	if (response.ok) return null;

	log.warn(
		{
			guildId,
			command: command.name,
			status: response.status,
			body: (await response.text().catch(() => "")).slice(0, 500)
		},
		"Discord refused a command's permissions."
	);

	if (response.status === 429)
		return "Discord is limiting how often permissions change. Wait a minute, then try again.";

	return `Discord refused the permissions of "${command.name}". You must be able to use that command yourself, and to manage every role, member and channel in its permissions. If you can't, ask the server's owner to sync.`;
}

/**
 * Requests OAuth2 credentials from Discord.
 *
 * @param body The form-encoded token request.
 * @returns The normalized OAuth2 credentials.
 */
async function requestDiscordToken(body: URLSearchParams): Promise<DiscordOAuthCredentials> {
	const environment = getDashboardEnvironment();
	body.set("client_id", environment.clientId);
	body.set("client_secret", environment.clientSecret);

	const response = await fetch(`${DiscordAPIURL}/oauth2/token`, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(DiscordRequestTimeout),
		headers: {
			"Content-Type": "application/x-www-form-urlencoded"
		},
		body
	});

	if (!response.ok) {
		const refreshFailed =
			body.get("grant_type") === "refresh_token" &&
			(response.status === 400 || response.status === 401);

		throw new DiscordRequestError(
			`Discord token exchange failed with ${response.status}.`,
			response.status,
			refreshFailed
		);
	}

	const token = parseDiscordToken(await response.json());

	return {
		accessToken: token.access_token,
		refreshToken: token.refresh_token,
		expiresAt: Date.now() + token.expires_in * 1_000
	};
}

/**
 * Calls an authenticated Discord API endpoint.
 *
 * @param path The API path to request.
 * @param accessToken The Discord bearer token.
 * @returns The decoded response body.
 */
async function requestDiscord<Value>(
	path: string,
	accessToken: string,
	signal = AbortSignal.timeout(DiscordRequestTimeout)
): Promise<Value> {
	const response = await fetch(`${DiscordAPIURL}${path}`, {
		redirect: "error",
		signal,
		headers: { Authorization: `Bearer ${accessToken}` }
	});

	if (!response.ok) {
		const error = new DiscordRequestError(
			`Discord API request failed with ${response.status}.`,
			response.status,
			response.status === 401
		);
		if (response.status === 429) {
			const body = (await response.json().catch(() => null)) as {
				/**
				 * The retry delay reported by Discord, in seconds.
				 */
				retry_after?: unknown;
			} | null;
			const delay = Number(body?.retry_after ?? response.headers.get("retry-after") ?? 60);
			error.retryAt =
				Date.now() + Math.max(1000, Number.isFinite(delay) ? delay * 1000 : 60_000);
		}
		throw error;
	}
	return response.json() as Promise<Value>;
}

/**
 * Creates HTTP Basic authorization for Discord's OAuth2 token endpoints.
 *
 * @returns The encoded authorization header.
 */
function createClientAuthorization(): string {
	const { clientId, clientSecret } = getDashboardEnvironment();
	return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
}

/**
 * Checks whether a partial guild grants configuration access.
 *
 * @param guild The partial Discord guild.
 * @returns Whether the current user owns or can manage the guild.
 */
function canManageGuild(guild: DiscordGuildResponse): boolean {
	if (guild.owner) return true;

	const permissions = BigInt(guild.permissions);
	return (permissions & 0x28n) !== 0n;
}

/**
 * Parses a Discord OAuth2 token response.
 *
 * @param value The untrusted response body.
 * @returns The validated token response.
 */
function parseDiscordToken(value: unknown): DiscordTokenResponse {
	if (!isObject(value)) throw new Error("Discord returned an invalid OAuth2 response.");

	const accessToken = value.access_token;
	const refreshToken = value.refresh_token;
	const expiresIn = value.expires_in;

	if (
		typeof accessToken !== "string" ||
		typeof refreshToken !== "string" ||
		typeof expiresIn !== "number" ||
		!Number.isFinite(expiresIn) ||
		expiresIn <= 0
	) {
		throw new Error("Discord returned incomplete OAuth2 credentials.");
	}

	return {
		access_token: accessToken,
		refresh_token: refreshToken,
		expires_in: expiresIn
	};
}

/**
 * Parses a Discord user response.
 *
 * @param value The untrusted response body.
 * @returns The validated Discord user.
 */
function parseDiscordUser(value: unknown): DiscordUserResponse {
	if (!isObject(value)) throw new Error("Discord returned an invalid user.");

	if (
		typeof value.id !== "string" ||
		typeof value.username !== "string" ||
		(value.global_name !== null && typeof value.global_name !== "string") ||
		(value.avatar !== null && typeof value.avatar !== "string")
	) {
		throw new Error("Discord returned an incomplete user.");
	}

	return {
		id: value.id,
		username: value.username,
		global_name: value.global_name,
		avatar: value.avatar
	};
}

/**
 * Parses a Discord partial-guild collection.
 *
 * @param value The untrusted response body.
 * @returns The validated partial guilds.
 */
function parseDiscordGuilds(value: unknown): DiscordGuildResponse[] {
	if (!Array.isArray(value)) throw new Error("Discord returned an invalid guild collection.");
	if (value.length > 200) throw new Error("Discord returned too many guilds in one page.");
	return value.map(parseDiscordGuild);
}

/**
 * Parses one Discord partial guild.
 *
 * @param value The untrusted guild value.
 * @returns The validated partial guild.
 */
function parseDiscordGuild(value: unknown): DiscordGuildResponse {
	if (!isObject(value)) throw new Error("Discord returned an invalid guild.");

	if (
		typeof value.id !== "string" ||
		!/^\d{17,20}$/.test(value.id) ||
		typeof value.name !== "string" ||
		value.name.length > 256 ||
		(value.icon !== null && typeof value.icon !== "string") ||
		typeof value.owner !== "boolean" ||
		typeof value.permissions !== "string"
	) {
		throw new Error("Discord returned an incomplete guild.");
	}

	return {
		id: value.id,
		name: value.name,
		icon: value.icon,
		owner: value.owner,
		permissions: value.permissions
	};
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
 * Returns the earliest safe retry time for a Discord rate-limit failure.
 */
export function getDiscordRetryAt(error: unknown): number {
	return error instanceof DiscordRequestError ? error.retryAt : 0;
}

/**
 * Builds the address of a server's icon.
 *
 * @param guildId The server.
 * @param icon The icon's hash, if it has one.
 * @returns The address, or null without an icon.
 */
export function guildIconUrl(guildId: string, icon: string | null | undefined): string | null {
	return icon ? `https://cdn.discordapp.com/icons/${guildId}/${icon}.webp?size=64` : null;
}
