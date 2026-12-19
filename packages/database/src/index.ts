export * from "./Enums.js";
export * from "./Schema.js";
export * from "./Ids.js";

const LEGACY_SSL_MODES = new Set(["prefer", "require", "verify-ca"]);

/**
 * Makes PostgreSQL SSL behavior explicit for connection-string parsers.
 *
 * pg currently treats several libpq SSL modes as `verify-full`, but that behavior
 * will change in its next major version. Rewriting those modes preserves the
 * current certificate and hostname verification behavior without emitting a
 * compatibility warning.
 *
 * @param connectionString The PostgreSQL connection string to normalize.
 * @returns The normalized connection string.
 */
export function normalizePostgresSslMode(connectionString: string): string {
	const url = new URL(connectionString);
	const sslMode = url.searchParams.get("sslmode");
	const usesLibpqSemantics = url.searchParams.get("uselibpqcompat") === "true";

	if (usesLibpqSemantics || !sslMode || !LEGACY_SSL_MODES.has(sslMode)) {
		return connectionString;
	}

	url.searchParams.set("sslmode", "verify-full");
	return url.toString();
}
