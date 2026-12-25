import {
	WithheldReason,
	CustomSignal,
	FILTER_BYPASS_KIND,
	GapInput,
	IMAGE_BACKUP_KIND,
	IMAGE_UNCHECKED_KIND,
	MAX_SIGNAL_CONTENT_LENGTH,
	MODERATION_FALLBACK_KIND,
	SignalInput,
	customSignalKindName
} from "@repaint/config";
import { DetectionGapReason, DetectionSubjectType } from "@repaint/database";
import {
	ModerationOutcome,
	EvidenceScore,
	ModelFailure,
	ScanTarget
} from "@lib/detection/Types.js";
import { BYPASS_CHECK_ID } from "@lib/detection/content/Filters.js";

/**
 * The score at which Repaint withholds content, whether or not OpenAI flagged it. It's deliberately
 * low: a false match costs evidence, and a miss shows what must not be shown.
 */
export const WITHHOLD_SCORE = 0.2;

/**
 * What a screen found.
 */
export type ScreenVerdict = "cleared" | "flagged" | "unchecked";

/**
 * Whether an image's file may be linked, and if not, why. Only `cleared` images are.
 */
export type ImageVerdict = "cleared" | "sexual" | WithheldReason;

/**
 * Image verdicts, the strictest first.
 */
const STRICTNESS: readonly ImageVerdict[] = ["sexual_minors", "sexual", "unchecked", "cleared"];

/**
 * Gets the one verdict for all of a message's images: the strictest of them. With no verdict, or
 * when some of the media was never looked at, they can't count as cleared.
 *
 * @param verdicts A verdict per frame.
 * @param isPartial Whether some of the media wasn't read.
 * @returns The verdict.
 */
export function strictestImageVerdict(
	verdicts: readonly ImageVerdict[],
	isPartial: boolean
): ImageVerdict {
	const all = isPartial || !verdicts.length ? [...verdicts, "unchecked"] : verdicts;

	return STRICTNESS.find(verdict => all.includes(verdict)) ?? "unchecked";
}

/**
 * What one message's content may be used for. Anything flagged as sexual content involving
 * minors is withheld, and so is an image flagged as sexual. A check that didn't run withholds too.
 */
export interface MessageScreen {
	/** Why the text is neither kept nor shown, or null when it may be. */
	readonly textWithheld: WithheldReason | null;

	/** A verdict per image, in the order the images were given. */
	readonly images: readonly ImageVerdict[];
}

/**
 * Checks one category for one kind of input. Anything short of a clear "no" for that input isn't
 * cleared.
 *
 * @param outcome What OpenAI said, if it was asked.
 * @param category The category.
 * @param inputType The kind of input the category must have been judged on.
 * @returns The verdict.
 */
function screen(
	outcome: ModerationOutcome | undefined,
	category: string,
	inputType: "text" | "image"
): ScreenVerdict {
	if (!outcome?.ok) return "unchecked";

	const score = outcome.scores[category];

	if (outcome.categories[category] === true || (score ?? 0) >= WITHHOLD_SCORE) return "flagged";
	// A category that wasn't judged on this input says nothing about it, whatever it scored.
	if (score === undefined || !outcome.appliedInputTypes[category]?.includes(inputType))
		return "unchecked";

	return "cleared";
}

/**
 * Screens text for sexual content involving minors. OpenAI judges that category from text only.
 *
 * @param outcome What OpenAI said about the text, if it was asked.
 * @returns The verdict.
 */
export function screenText(outcome: ModerationOutcome | undefined): ScreenVerdict {
	return screen(outcome, "sexual/minors", "text");
}

/**
 * Screens one image for sexual content.
 *
 * @param outcome What OpenAI said about the image, if it was asked.
 * @returns The verdict.
 */
export function screenImage(outcome: ModerationOutcome | undefined): ScreenVerdict {
	return screen(outcome, "sexual", "image");
}

/**
 * Screens a message. Images can't be judged for minors, so a message whose text is withheld
 * withholds its images too.
 *
 * @param data Whether the message has text, and what OpenAI said about it and each image.
 * @returns What may be kept and shown.
 */
export function screenMessage(data: {
	readonly hasText: boolean;
	readonly text?: ModerationOutcome;
	readonly images: readonly (ModerationOutcome | undefined)[];
}): MessageScreen {
	const verdict = data.hasText ? screenText(data.text) : "cleared";
	const textWithheld: WithheldReason | null =
		verdict === "cleared" ? null : verdict === "flagged" ? "sexual_minors" : "unchecked";

	return {
		textWithheld,
		images: data.images.map(outcome => {
			if (textWithheld) return textWithheld;

			const image = screenImage(outcome);

			return image === "flagged" ? "sexual" : image;
		})
	};
}

/**
 * The OpenAI score that produces a signal while Jev is unavailable.
 */
export const FALLBACK_SCORE = 0.8;

/**
 * The OpenAI score at which an image Jev couldn't check is flagged, for the categories the backup
 * image check is for. The rest need {@link FALLBACK_SCORE}. A photo in wet, see-through underwear
 * scored 0.6, and an explicit one 0.96.
 */
const BACKUP_SCORES: Readonly<Record<string, number>> = { sexual: 0.5, "violence/graphic": 0.5 };

/**
 * The input a gap names when flagged content couldn't be screened.
 */
export const CONTENT_SCREEN_INPUT = "content_screen";

/**
 * Gets the reason a coverage gap gives for a failed request.
 *
 * @param failure Why the request failed.
 * @returns The gap's reason.
 */
export function gapReasonFor(failure: ModelFailure): DetectionGapReason {
	switch (failure.kind) {
		case "timeout":
			return DetectionGapReason.Timeout;

		case "rate_limited":
		case "unavailable":
		case "account":
			return DetectionGapReason.Unavailable;

		case "rejected":
		case "invalid":
			return DetectionGapReason.Failed;
	}
}

/**
 * Records that a check on a message couldn't run.
 *
 * @param target The message.
 * @param input What wasn't checked.
 * @param reason Why.
 * @returns The gap.
 */
export function messageGap(
	target: ScanTarget,
	input: string,
	reason: DetectionGapReason
): GapInput {
	return {
		subject: subjectOf(target),
		memberId: target.authorId,
		// A profile's pictures are named as that. The names are the scanner's, which imports this.
		input: target.account && input === "message_media" ? "account_images" : input,
		reason,
		observedAt: target.observedAt
	};
}

/**
 * Makes a signal for each custom signal whose cutoff Jev's score reaches.
 *
 * @param data The message, the custom signals Jev was asked about, its scores, and why the
 * content is withheld, if it is.
 * @returns The signals.
 */
export function signalsFromScores(data: {
	readonly target: ScanTarget;
	readonly signals: readonly CustomSignal[];
	readonly scores: readonly EvidenceScore[];
	readonly withheld: WithheldReason | null;
}): SignalInput[] {
	const { target, signals, scores, withheld } = data;

	return signals.flatMap(signal => {
		const found = scores.find(score => score.signalId === signal.id);

		if (!found || found.score < signal.cutoff) return [];

		return [
			{
				...messageSignal(target, customSignalKindName(signal.id), withheld),
				confidence: found.confidence,
				evidence: {
					signal_id: signal.id,
					score: found.score,
					cutoff: signal.cutoff,
					...(withheld ? { withheld } : {})
				}
			}
		];
	});
}

/**
 * Makes a signal when Jev's Filter bypass score reaches its cutoff.
 *
 * @param data The message, the cutoff, Jev's scores, and why the content is withheld, if it is.
 * @returns The signal, or null.
 */
export function signalFromBypass(data: {
	readonly target: ScanTarget;
	readonly cutoff: number;
	readonly scores: readonly EvidenceScore[];
	readonly withheld: WithheldReason | null;
}): SignalInput | null {
	const { target, cutoff, scores, withheld } = data;
	const found = scores.find(score => score.signalId === BYPASS_CHECK_ID);

	if (!found || found.score < cutoff) return null;

	return {
		...messageSignal(target, FILTER_BYPASS_KIND.kind, withheld),
		confidence: found.confidence,
		evidence: { score: found.score, cutoff, ...(withheld ? { withheld } : {}) }
	};
}

/**
 * Makes a signal from OpenAI's moderation of a message's text or frames, for what Jev couldn't
 * check. It's marked as a fallback result, so with the default safety settings it alerts and never
 * acts alone. The reply about the text is also its screen, so it's applied here whatever the
 * caller passes.
 *
 * @param data The message; what OpenAI said about its text, if it was asked, and whether that
 * counts as a result too; what it said about each frame; and any other reason the content is
 * withheld.
 * @returns The signal for the highest category that reaches {@link FALLBACK_SCORE}, or null.
 */
export function signalFromModeration(data: {
	readonly target: ScanTarget;
	readonly outcome?: ModerationOutcome;
	/** Whether the text's categories count. False when Jev checked the text. */
	readonly countsText?: boolean;
	readonly frames?: readonly ModerationOutcome[];
	readonly withheld: WithheldReason | null;
}): SignalInput | null {
	const { target, outcome, countsText = true, frames = [] } = data;

	const screened = screenMessage({
		hasText: Boolean(target.text),
		text: outcome,
		images: []
	}).textWithheld;

	const withheld = stricter(data.withheld, screened);
	const scores: [string, number][] = [];

	if (countsText && outcome?.ok) scores.push(...Object.entries(outcome.scores));

	for (const frame of frames) {
		if (!frame.ok) continue;

		// A category that wasn't judged on the image says nothing about it.
		for (const [category, score] of Object.entries(frame.scores))
			if (frame.appliedInputTypes[category]?.includes("image"))
				scores.push([category, score]);
	}

	let top: { category: string; score: number } | null = null;

	for (const [category, score] of scores)
		if (score >= FALLBACK_SCORE && (!top || score > top.score)) top = { category, score };

	if (!top) return null;

	return {
		...messageSignal(target, MODERATION_FALLBACK_KIND.kind, withheld),
		confidence: top.score,
		fallback: true,
		evidence: { ...top, ...(withheld ? { withheld } : {}) }
	};
}

/**
 * Makes a signal from OpenAI's check of images Jev couldn't. Like any fallback result, it doesn't
 * act alone with the default safety settings.
 *
 * @param data The message, what OpenAI said about each frame, and why the text is withheld, if it
 * is.
 * @returns The signal for the highest category that reaches its cutoff, or null.
 */
export function signalFromBackup(data: {
	readonly target: ScanTarget;
	readonly frames: readonly ModerationOutcome[];
	readonly withheld: WithheldReason | null;
}): SignalInput | null {
	const { target, frames, withheld } = data;
	const [top] = frames
		.flatMap(frame =>
			frame.ok
				? Object.entries(frame.scores)
						// A category that wasn't judged on the image says nothing about it.
						.filter(([category]) =>
							frame.appliedInputTypes[category]?.includes("image")
						)
						.map(([category, score]) => ({ category, score }))
				: []
		)
		.filter(({ category, score }) => score >= (BACKUP_SCORES[category] ?? FALLBACK_SCORE))
		.sort((first, second) => second.score - first.score);

	if (!top) return null;

	return {
		...messageSignal(target, IMAGE_BACKUP_KIND.kind, withheld),
		confidence: top.score,
		fallback: true,
		evidence: { ...top, ...(withheld ? { withheld } : {}) }
	};
}

/**
 * Makes a signal for a message whose images neither Jev nor OpenAI could check. It has no
 * confidence, so it doesn't justify an automatic action.
 *
 * @param target The message.
 * @param withheld Why the text is withheld, or null when it isn't.
 * @returns The signal.
 */
export function signalFromUnchecked(
	target: ScanTarget,
	withheld: WithheldReason | null
): SignalInput {
	return {
		...messageSignal(target, IMAGE_UNCHECKED_KIND.kind, withheld),
		confidence: 0,
		fallback: true,
		evidence: withheld ? { withheld } : {}
	};
}

/**
 * Builds the parts every signal about a message shares. Withheld text is left out, and a screen
 * that couldn't run is recorded on the signal.
 *
 * @param target The message.
 * @param kind The signal's kind.
 * @param withheld Why the content is withheld, or null when it isn't.
 * @returns The shared parts.
 */
function messageSignal(
	target: ScanTarget,
	kind: string,
	withheld: WithheldReason | null
): Omit<SignalInput, "confidence" | "evidence"> {
	return {
		kind,
		subject: subjectOf(target),
		memberId: target.authorId,
		channelId: target.account ? undefined : target.channelId,
		observedAt: target.observedAt,
		content:
			withheld || !target.text
				? undefined
				: { text: target.text.slice(0, MAX_SIGNAL_CONTENT_LENGTH) },
		gaps:
			withheld === "unchecked"
				? [{ input: CONTENT_SCREEN_INPUT, reason: DetectionGapReason.Unavailable }]
				: [],
		// A retried or repeated scan of the same message never counts twice, an edit's included,
		// nor does a profile value read again.
		idempotencyKey: target.renews?.kinds.includes(kind)
			? `${scanKey(target, kind)}:${target.renews.at}`
			: scanKey(target, kind)
	};
}

/**
 * Gets what a scan's finding is about: a message, or for a profile, its member.
 *
 * @param target The message or profile.
 * @returns The subject.
 */
function subjectOf(target: ScanTarget): { type: DetectionSubjectType; id: string } {
	return target.account
		? { type: DetectionSubjectType.Member, id: target.authorId }
		: { type: DetectionSubjectType.Message, id: target.messageId };
}

/**
 * Names a scan's finding, so a repeat of it counts once.
 *
 * @param target The message or profile.
 * @param kind The signal's kind.
 * @returns The key.
 */
function scanKey(target: ScanTarget, kind: string): string {
	return target.account
		? `account:${target.authorId}:${target.account.key}:${kind}`
		: `scan:${target.messageId}:${kind}`;
}

/**
 * Gets the stricter of two reasons to withhold content.
 *
 * @param first One reason, or null.
 * @param second The other, or null.
 * @returns The stricter reason, or null when neither withholds.
 */
function stricter(
	first: WithheldReason | null,
	second: WithheldReason | null
): WithheldReason | null {
	if (first === "sexual_minors" || second === "sexual_minors") return "sexual_minors";

	return first ?? second;
}
