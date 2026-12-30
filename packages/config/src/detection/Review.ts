import { DetectionActionType, DetectionCaseStatus, InfractionAction } from "@repaint/database";

import { scoreSignals, type WeightedSignal } from "./Scoring.js";
import type { DetectionActionConfig, DetectionFlow, DetectionLevel } from "./Settings.js";

/**
 * A moderator's decision on a case.
 */
export type ReviewVerdict = "confirm" | "dismiss";

/**
 * The punishments that can be undone afterwards.
 */
const REVERSIBLE_PUNISHMENTS: readonly string[] = [
	InfractionAction.Warn,
	InfractionAction.Mute,
	InfractionAction.Ban
];

/**
 * Finds the level a score reaches.
 *
 * @param levels The flow's levels, from lowest to highest.
 * @param score The score.
 * @returns The highest level the score reaches, or null when no level covers it.
 */
export function selectLevel(
	levels: readonly DetectionLevel[],
	score: number
): DetectionLevel | null {
	return levels.findLast(level => score >= level.min_score) ?? null;
}

/**
 * Picks the signals that may justify acting without a moderator: the live, counting ones confident
 * enough to act, without fallback results unless the flow allows them.
 *
 * @param flow The flow's safety settings.
 * @param signals The signals.
 * @param now The current time.
 * @returns The ones that may justify an automatic action.
 */
export function actionableSignals(
	flow: Pick<DetectionFlow, "safety">,
	signals: readonly WeightedSignal[],
	now: Date
): WeightedSignal[] {
	return signals.filter(
		signal =>
			signal.weight > 0 &&
			signal.expiresAt > now &&
			signal.confidence >= flow.safety.min_action_confidence &&
			(flow.safety.act_on_fallback || !signal.fallback)
	);
}

/**
 * Checks whether a level may act on a case without a moderator. The signals that may justify acting
 * must pass the opening rule and reach the level's score on their own, whatever their source.
 *
 * @param flow The flow's safety settings and opening rule.
 * @param level The level the whole case reached.
 * @param signals The case's signals.
 * @param now The current time.
 * @returns Whether the level may act.
 */
export function canActAutomatically(
	flow: Pick<DetectionFlow, "threshold" | "strong_weight" | "min_kinds" | "safety">,
	level: Pick<DetectionLevel, "min_score">,
	signals: readonly WeightedSignal[],
	now: Date
): boolean {
	const scored = scoreSignals(actionableSignals(flow, signals, now), flow, now);

	return scored.meetsOpenRule && scored.score >= level.min_score;
}

/**
 * Checks whether an action does something to a member or their content. In a case waiting for
 * review these wait for approval, while notifications and logs run at once.
 *
 * @param type The action's type.
 * @returns Whether it needs approval in a case waiting for review.
 */
export function isEnforcement(type: DetectionActionConfig["type"] | DetectionActionType): boolean {
	return type === DetectionActionType.DeleteContent || type === DetectionActionType.Infraction;
}

/**
 * Checks whether a completed action can be undone. A warning, mute, or ban can, and a kick or a
 * deleted message can't.
 *
 * @param action The action.
 * @returns Whether marking its case as a false positive should undo it.
 */
export function isReversible(action: {
	readonly type: DetectionActionType;
	readonly params: unknown;
}): boolean {
	if (action.type !== DetectionActionType.Infraction) return false;

	const { params } = action;
	const punishment =
		typeof params === "object" && params !== null && "action" in params
			? params.action
			: undefined;

	return typeof punishment === "string" && REVERSIBLE_PUNISHMENTS.includes(punishment);
}

/**
 * Checks whether a case still accepts a verdict. Open cases and cases a flow closed by itself can be
 * reviewed, so an automatic action can be marked as a false positive. Other outcomes are final.
 *
 * @param status The case's status.
 * @returns Whether a moderator may confirm or dismiss it.
 */
export function isReviewable(status: DetectionCaseStatus): boolean {
	return status === DetectionCaseStatus.Open || status === DetectionCaseStatus.AutoResolved;
}

/**
 * Checks whether a signal holds anything its alert can't show: text it withheld, or images that
 * weren't cleared and aren't all linked. Nobody confirms a case without being shown its content, so one holding
 * any of this can only be confirmed by deleting.
 *
 * @param evidence The signal's evidence.
 * @returns Whether it does.
 */
export function isWithheldEvidence(evidence: unknown): boolean {
	if (typeof evidence !== "object" || evidence === null) return false;

	const images = "images" in evidence ? evidence.images : undefined;

	const isLinked = "linked" in evidence && evidence.linked === true;

	return "withheld" in evidence || (images !== undefined && images !== "cleared" && !isLinked);
}

/**
 * Gets the status a verdict leaves a case in.
 *
 * @param verdict The verdict.
 * @returns The status.
 */
export function verdictStatus(verdict: ReviewVerdict): DetectionCaseStatus {
	return verdict === "confirm" ? DetectionCaseStatus.Confirmed : DetectionCaseStatus.Dismissed;
}
