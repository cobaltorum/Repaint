import { z } from "zod";

/**
 * The longest a report block with an end may last, in milliseconds.
 */
export const MAX_REPORT_BLOCK_MS = 365 * 86_400_000;

/**
 * The shortest a report block with an end may last, in milliseconds.
 */
export const MIN_REPORT_BLOCK_MS = 60_000;

/**
 * A member barred from reporting messages, until a time or until someone lifts it.
 */
const ReportBlockObjectSchema = z.object({
	/** The member's ID. */
	user_id: z.string().regex(/^\d{17,20}$/),

	/** When the block ends, in seconds since 1970, or null to last until lifted. */
	until: z.number().int().positive().nullable().default(null)
});

/**
 * A member barred from reporting messages. Older settings listed only the member's ID, which is a
 * block without an end.
 */
export const ReportBlockSchema = z.union([
	z
		.string()
		.regex(/^\d{17,20}$/)
		.transform(user_id => ({ user_id, until: null })),
	ReportBlockObjectSchema
]);

/**
 * A member barred from reporting messages.
 */
export type ReportBlock = z.output<typeof ReportBlockObjectSchema>;

/**
 * Checks whether a block still applies.
 *
 * @param block The block.
 * @param now The current time, in milliseconds.
 * @returns Whether it has no end or ends later.
 */
export function isReportBlockActive(block: ReportBlock, now: number): boolean {
	return block.until === null || block.until * 1_000 > now;
}

/**
 * Finds what bars a member from reporting now. Where a list names someone more than once, the
 * longest block stands.
 *
 * @param blocks The server's blocks.
 * @param userId The member's ID.
 * @param now The current time, in milliseconds.
 * @returns The block, or null when nothing bars them.
 */
export function findReportBlock(
	blocks: readonly ReportBlock[],
	userId: string,
	now: number
): ReportBlock | null {
	let longest: ReportBlock | null = null;

	for (const block of blocks) {
		if (block.user_id !== userId || !isReportBlockActive(block, now)) continue;
		if (block.until === null) return block;
		if (!longest || longest.until! < block.until) longest = block;
	}

	return longest;
}

/**
 * Changes what bars one member, dropping every block that has ended along the way. Nothing else
 * removes an ended block, which simply stops applying.
 *
 * @param blocks The server's blocks.
 * @param userId The member's ID.
 * @param until When their new block ends, in seconds since 1970, null for no end, or undefined to
 * lift it.
 * @param now The current time, in milliseconds.
 * @returns The new list.
 */
export function setReportBlock(
	blocks: readonly ReportBlock[],
	userId: string,
	until: number | null | undefined,
	now: number
): ReportBlock[] {
	const kept = blocks.filter(
		block => block.user_id !== userId && isReportBlockActive(block, now)
	);

	return until === undefined ? kept : [...kept, { user_id: userId, until }];
}
