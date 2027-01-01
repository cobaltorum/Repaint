import { decodeBase32 } from "./Totp";

import pino from "pino";

/**
 * The dev panel's settings. Every one is required, and the panel refuses to start without them:
 * nothing here has a default that could leave it open.
 */
export interface PanelEnvironment {
	/** The Discord application's client ID. */
	readonly clientId: string;

	/** The Discord application's client secret. */
	readonly clientSecret: string;

	/** Where the panel is served, such as https://dev.paint.blue. */
	readonly origin: string;

	/** The OAuth2 callback, which must be registered with Discord. */
	readonly redirectUri: string;

	/**
	 * The developers, by Discord user ID, with each one's authenticator secret. Read from the
	 * environment, never the database, so no database write can make someone a developer.
	 */
	readonly developers: ReadonlyMap<string, Uint8Array>;

	/** The database connection, with full access. */
	readonly databaseUrl: string;

	/**
	 * A login that can only read, which the SQL console uses until writing is unlocked. A
	 * read-only transaction alone isn't enough: a query can end it with COMMIT and go on writing.
	 */
	readonly readDatabaseUrl: string;

	/** Redis, for sessions and rate limits. */
	readonly redisUrl: string;

	/** Whether the panel runs on a loopback address, for development. */
	readonly isLocal: boolean;

	/** Whether to read the caller's address from X-Forwarded-For, behind a reverse proxy. */
	readonly trustProxy: boolean;

	/** A header the proxy in front always sets to the caller's address, read before the others. */
	readonly addressHeader: string | null;
}

/** The panel's logger. Audit entries are logged here too, so they outlive the database. */
export const log = pino({ name: "devpanel", level: process.env.LOG_LEVEL ?? "info" });

let environment: PanelEnvironment | null = null;

/**
 * Reads and checks the panel's settings, once.
 *
 * @returns The settings.
 * @throws Error If any setting is missing or invalid.
 */
export function getPanelEnvironment(): PanelEnvironment {
	if (environment) return environment;

	const origin = new URL(required("DEVPANEL_ORIGIN")).origin;
	const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);

	if (!isLocal && !origin.startsWith("https://"))
		throw new Error("DEVPANEL_ORIGIN must use HTTPS outside local development.");

	environment = {
		clientId: required("DISCORD_CLIENT_ID"),
		clientSecret: required("DISCORD_CLIENT_SECRET"),
		origin,
		redirectUri: `${origin}/callback`,
		developers: readDevelopers(),
		databaseUrl: required("DEVPANEL_DATABASE_URL"),
		readDatabaseUrl: required("DEVPANEL_READ_DATABASE_URL"),
		redisUrl: required("DEVPANEL_REDIS_URL"),
		isLocal,
		trustProxy: process.env.DEVPANEL_TRUST_PROXY === "true",
		addressHeader: process.env.DEVPANEL_ADDRESS_HEADER || null
	};

	return environment;
}

/**
 * Reads the developers and their authenticator secrets. Every developer must have a secret, and
 * every secret must belong to a developer.
 *
 * @returns Each developer's secret, by Discord user ID.
 * @throws Error If the lists don't match or a secret is invalid.
 */
function readDevelopers(): Map<string, Uint8Array> {
	const ids = required("DEVPANEL_DEVELOPERS")
		.split(",")
		.map(id => id.trim())
		.filter(Boolean);
	const secrets = new Map<string, Uint8Array>();

	for (const entry of required("DEVPANEL_TOTP_SECRETS").split(",")) {
		const [id, secret] = entry.trim().split(":");
		if (!id || !secret) throw new Error("DEVPANEL_TOTP_SECRETS entries are id:secret.");

		const bytes = decodeBase32(secret);
		if (bytes.length < 20)
			throw new Error(`The authenticator secret for ${id} is too short.`);

		secrets.set(id, bytes);
	}

	if (!ids.length) throw new Error("DEVPANEL_DEVELOPERS lists no developers.");

	for (const id of ids) {
		if (!/^\d{17,20}$/.test(id)) throw new Error(`${id} isn't a Discord user ID.`);
		if (!secrets.has(id)) throw new Error(`${id} has no authenticator secret.`);
	}

	for (const id of secrets.keys())
		if (!ids.includes(id)) throw new Error(`${id} has a secret but isn't a developer.`);

	return secrets;
}

/**
 * Reads a setting that must be set.
 *
 * @param name The setting.
 * @returns Its value.
 * @throws Error If it's missing.
 */
function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} isn't set.`);

	return value;
}
