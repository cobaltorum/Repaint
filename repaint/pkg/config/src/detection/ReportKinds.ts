import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { z } from "zod";

import type { SignalKindDefinition } from "./Kinds.js";

/**
 * A Discord ID.
 */
const Snowflake = z.string().regex(/^\d{17,20}$/);

/**
 * The longest reason a moderator's flag keeps.
 */
export const MAX_FLAG_REASON = 500;

/**
 * A member's report of a message. It holds no reported text: the report keeps that, under its
 * own rules. Its switch is in the AI Auto Moderation settings, off unless a server turns it on.
 */
export const MESSAGE_REPORT_KIND: SignalKindDefinition = {
	kind: "repaint.report.message",
	source: SignalSource.Report,
	label: "Member reports",
	subjects: [DetectionSubjectType.Message],
	weight: 40,
	minConfidence: 0,
	expiresAfterMs: 86_400_000,
	evidence: z.object({ report_id: z.string().max(32) }),
	content: null
};

/**
 * A moderator's flag. It opens or joins a case in the flow they choose, which always waits for
 * review.
 */
export const MODERATOR_FLAG_KIND: SignalKindDefinition = {
	kind: "repaint.report.moderator_flag",
	source: SignalSource.Report,
	label: "Moderator's flag",
	subjects: [DetectionSubjectType.Member, DetectionSubjectType.Message],
	weight: 100,
	minConfidence: 0,
	expiresAfterMs: 7 * 86_400_000,
	evidence: z.object({
		moderator_id: Snowflake,

		/** Why, in the moderator's words. */
		reason: z.string().max(MAX_FLAG_REASON).optional()
	}),
	content: null
};

/**
 * The kinds people send.
 */
export const BUILT_IN_REPORT_KINDS: readonly SignalKindDefinition[] = [
	MESSAGE_REPORT_KIND,
	MODERATOR_FLAG_KIND
];

/**
 * Reads who flagged something by hand, and why, from a flag's evidence.
 *
 * @param evidence The signal's evidence.
 * @returns The moderator and the reason, or null where it isn't a flag's.
 */
export function readFlag(
	evidence: unknown
): { readonly moderatorId: string; readonly reason: string | null } | null {
	const parsed = MODERATOR_FLAG_KIND.evidence.safeParse(evidence);

	if (!parsed.success) return null;

	const { moderator_id: moderatorId, reason } = parsed.data;

	return typeof moderatorId === "string"
		? { moderatorId, reason: typeof reason === "string" ? reason : null }
		: null;
}
