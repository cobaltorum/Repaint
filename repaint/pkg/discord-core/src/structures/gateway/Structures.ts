/**
 * Discord Gateway connection metadata.
 */
export type GatewayInfo = {
	/**
	 * The WebSocket URL used to connect to the Gateway.
	 */
	url: string;

	/**
	 * Discord's recommended shard count, when requested for a bot.
	 */
	shards: number | null;

	/**
	 * Session-start limits for the bot, when supplied.
	 */
	sessionStartLimit: GatewaySessionStartLimit | null;
};

/**
 * The current Gateway session-start limits.
 */
export type GatewaySessionStartLimit = {
	/**
	 * The total number of session starts in the current window.
	 */
	total: number;

	/**
	 * The remaining number of session starts.
	 */
	remaining: number;

	/**
	 * The number of milliseconds until the limit resets.
	 */
	resetAfter: number;

	/**
	 * The number of identify requests allowed per five seconds.
	 */
	maxConcurrency: number;
};
