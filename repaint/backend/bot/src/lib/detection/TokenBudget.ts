/**
 * The shares of a server's monthly AI budget it's told about, in percent, smallest first.
 */
export const BUDGET_NOTICES = [80, 100] as const;

/** A share of the monthly budget a server is told about. */
export type BudgetNotice = (typeof BUDGET_NOTICES)[number];

/**
 * Finds the highest share of the monthly budget a server's tokens have reached.
 *
 * @param tokens The tokens used this month.
 * @param limit The tier's tokens per month.
 * @returns The share reached, or null below the first.
 */
export function budgetNotice(tokens: number, limit: number): BudgetNotice | null {
	if (limit <= 0) return 100;

	const used = (tokens / limit) * 100;

	return BUDGET_NOTICES.findLast(share => used >= share) ?? null;
}

/**
 * Finds when the monthly budget resets: the start of the next UTC month.
 *
 * @param now The current time.
 * @returns The reset, as a Unix timestamp in seconds.
 */
export function budgetResetsAt(now: Date): number {
	return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1_000);
}
