import { createHash } from "node:crypto";

/**
 * Hashes a configuration value regardless of the order of its object keys. The database
 * stores configurations as jsonb, which reorders keys, so the same configuration must hash
 * the same before and after it is saved and loaded again.
 *
 * @param value The configuration, or part of one.
 * @returns A SHA-256 hex digest.
 */
export function createConfigHash(value: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(sortKeys(value)))
		.digest("hex");
}

/**
 * Copies a JSON value with every object's keys in sorted order.
 */
function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value === null || typeof value !== "object") return value;

	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map(key => [key, sortKeys((value as Record<string, unknown>)[key])])
	);
}
