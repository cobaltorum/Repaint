import type {
	APIGatewayBotInfo,
	APIGatewayInfo,
	APIGatewaySessionStartLimit
} from "@discordjs/core";
import type { GatewayInfo, GatewaySessionStartLimit } from "./Structures.js";

/**
 * Transforms Gateway session-start limits.
 *
 * @param data The raw session-start limits.
 * @returns The normalized session-start limits.
 */
export function transformGatewaySessionStartLimit(
	data: APIGatewaySessionStartLimit
): GatewaySessionStartLimit {
	return {
		total: data.total,
		remaining: data.remaining,
		resetAfter: data.reset_after,
		maxConcurrency: data.max_concurrency
	};
}

/**
 * Transforms Gateway connection metadata.
 *
 * @param data The raw Gateway response.
 * @returns The normalized Gateway metadata.
 */
export function transformGatewayInfo(data: APIGatewayInfo | APIGatewayBotInfo): GatewayInfo {
	return {
		url: data.url,
		shards: "shards" in data ? data.shards : null,
		sessionStartLimit:
			"session_start_limit" in data
				? transformGatewaySessionStartLimit(data.session_start_limit)
				: null
	};
}
