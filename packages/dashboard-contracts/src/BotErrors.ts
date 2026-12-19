/**
 * A credential-free bot failure visible to the affected guild's dashboard users.
 */
export interface DashboardBotError {
	/**
	 * The identifier used to group repeated failures.
	 */
	id: string;

	/**
	 * A short description of the failure.
	 */
	title: string;

	/**
	 * The explained cause of the failure.
	 */
	description: string;

	/**
	 * Steps that can help resolve the problem.
	 */
	solution: string;

	/**
	 * The operation Repaint was attempting.
	 */
	operation: string;

	/**
	 * Discord's error code or a known configuration failure code.
	 */
	code: string;

	/**
	 * The affected channel, when known.
	 */
	channelId: string | null;

	/**
	 * The affected member or user, when known.
	 */
	targetId: string | null;

	/**
	 * The response that failed to render or send.
	 */
	responseKey: string | null;

	/**
	 * The automod rule associated with the failure.
	 */
	ruleId: string | null;

	/**
	 * The number of occurrences grouped into this entry.
	 */
	occurrences: number;

	/**
	 * The first occurrence as an ISO timestamp.
	 */
	firstSeenAt: string;

	/**
	 * The latest occurrence as an ISO timestamp.
	 */
	lastSeenAt: string;
}

/**
 * One bounded page of a guild's bot failures.
 */
export interface DashboardBotErrors {
	/**
	 * The newest matching failures, with repeated occurrences grouped together.
	 */
	entries: DashboardBotError[];

	/**
	 * The opaque cursor for an older page, or null when the list is complete.
	 */
	nextCursor: string | null;
}
