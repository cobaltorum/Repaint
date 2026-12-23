import pino from "pino";

/**
 * Environment values required by the dashboard.
 */
export interface DashboardEnvironment {
	/**
	 * Signs anonymous OAuth rate-limit cookies; this is not a bot transport credential.
	 */
	readonly sessionSecret: string;

	/**
	 * The Discord application's client ID.
	 */
	readonly clientId: string;

	/**
	 * The Discord application's client secret.
	 */
	readonly clientSecret: string;

	/**
	 * The public origin hosting the dashboard.
	 */
	readonly origin: string;

	/**
	 * The OAuth2 callback registered with Discord.
	 */
	readonly redirectUri: string;

	/**
	 * Whether authentication cookies require HTTPS.
	 */
	readonly secureCookies: boolean;

	/**
	 * The Redis connection URL used for shared security state.
	 */
	readonly redisUrl: string;

	/**
	 * The bot's API for the dashboard, such as `http://repaint-bot:3008`.
	 */
	readonly botApiUrl: string;

	/**
	 * The secret sent with every call to the bot. It must match the bot's DASHBOARD_API_TOKEN.
	 */
	readonly botApiToken: string;

	/**
	 * Whether the application should emit HTTP Strict Transport Security.
	 */
	readonly enableHsts: boolean;

	/**
	 * Whether the dashboard is restricted to a loopback development origin.
	 */
	readonly localDevelopment: boolean;
}

let environment: DashboardEnvironment | null = null;

/**
 * Gets and validates the dashboard environment.
 *
 * @returns The validated environment.
 * @throws If an OAuth environment variable is missing or invalid.
 */
export function getDashboardEnvironment(): DashboardEnvironment {
	if (environment) return environment;

	const clientId = getRequiredEnvironmentValue("DISCORD_CLIENT_ID");
	const clientSecret = getRequiredEnvironmentValue("DISCORD_CLIENT_SECRET");
	const sessionSecret = getRequiredEnvironmentValue("DASHBOARD_SESSION_SECRET");
	if (Buffer.byteLength(sessionSecret) < 32)
		throw new Error("DASHBOARD_SESSION_SECRET must contain at least 32 bytes.");
	const origin = normalizeOrigin(process.env.DASHBOARD_ORIGIN ?? "http://localhost:3002");
	const originUrl = new URL(origin);
	const localDevelopment = isLoopbackHostname(originUrl.hostname);
	const redisUrl = normalizeRedisUrl(process.env.DASHBOARD_REDIS_URL);
	const enableHsts = parseBoolean("DASHBOARD_ENABLE_HSTS", false);
	const botApiUrl = new URL(getRequiredEnvironmentValue("BOT_API_URL")).origin;
	const botApiToken = getRequiredEnvironmentValue("BOT_API_TOKEN");

	if (Buffer.byteLength(botApiToken) < 32)
		throw new Error("BOT_API_TOKEN must contain at least 32 bytes.");

	if (!localDevelopment && originUrl.protocol !== "https:") {
		throw new Error("DASHBOARD_ORIGIN must use HTTPS outside local development.");
	}

	if (!localDevelopment && !redisUrl) {
		throw new Error("DASHBOARD_REDIS_URL is required outside local development.");
	}

	if (!redisUrl)
		throw new Error(
			"DASHBOARD_REDIS_URL is required for dashboard sessions and rate limits."
		);

	environment = {
		sessionSecret,
		clientId,
		clientSecret,
		origin,
		redirectUri: `${origin}/callback`,
		secureCookies: originUrl.protocol === "https:",
		redisUrl,
		botApiUrl,
		botApiToken,
		enableHsts,
		localDevelopment
	};

	return environment;
}

/**
 * Gets a required environment variable.
 *
 * @param name The environment variable name.
 * @returns The trimmed environment value.
 * @throws If the variable is missing or empty.
 */
function getRequiredEnvironmentValue(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} is not configured.`);
	return value;
}

/**
 * Validates and normalizes the dashboard's public origin.
 *
 * @param value The configured origin.
 * @returns The normalized origin without a trailing slash.
 * @throws If the value is not an HTTP or HTTPS origin.
 */
function normalizeOrigin(value: string): string {
	const url = new URL(value);

	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.pathname !== "/" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error("DASHBOARD_ORIGIN must be an HTTP or HTTPS origin without a path.");
	}

	return url.origin;
}

/**
 * Validates an optional Redis connection URL.
 *
 * @param value The configured Redis URL.
 * @returns The normalized Redis URL, or null when it is not configured.
 */
function normalizeRedisUrl(value: string | undefined): string | null {
	if (!value?.trim()) return null;

	const url = new URL(value.trim());
	if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
		throw new Error("DASHBOARD_REDIS_URL must use redis:// or rediss://.");
	}

	return url.toString();
}

/**
 * Parses a strict boolean environment option.
 *
 * @param name The environment variable name.
 * @param fallback The value used when the option is absent.
 * @returns The parsed boolean value.
 */
function parseBoolean(name: string, fallback: boolean): boolean {
	const value = process.env[name]?.trim();
	if (!value) return fallback;
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error(`${name} must be true or false.`);
}

/**
 * Checks whether a hostname identifies the local machine.
 *
 * @param hostname The normalized URL hostname.
 * @returns Whether the hostname is a supported loopback address.
 */
function isLoopbackHostname(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * The server's logger. Server functions log through it, never with console, so every line carries
 * its level and context. LOG_LEVEL sets how much is written.
 */
export const log = pino({
	name: "repaint-dashboard",
	level: process.env.LOG_LEVEL ?? "info",
	// Session secrets and tokens never reach the log.
	redact: ["*.token", "*.accessToken", "*.refreshToken", "*.secret", "*.csrfToken", "cookie"]
});
