import { EvidenceKind } from "@repaint/database";

/**
 * What one command may add, so evidence can't flood an infraction or its log.
 */
export const EVIDENCE_LIMITS = {
	/** Pieces of evidence per command. */
	items: 25,
	/** Characters in a link. */
	link: 2_048,
	/** Characters in a piece of text. */
	text: 1_000
} as const;

/**
 * One piece of evidence, before it's stored.
 */
export interface EvidenceItem {
	readonly kind: EvidenceKind;
	readonly content: string;
}

/**
 * Why evidence was refused.
 */
export type EvidenceProblem = "too_many" | "item_too_long";

/**
 * Reads a word as a link: an http or https URL, optionally in the angle brackets that stop Discord
 * from embedding it. Other schemes, such as `javascript:`, never count as links.
 *
 * @param word The word.
 * @returns The URL, or null when the word isn't one.
 */
function readLink(word: string): string | null {
	const url = /^<(.+)>$/.exec(word)?.[1] ?? word;

	return /^https?:\/\/\S+$/i.test(url) && URL.canParse(url) ? url : null;
}

/**
 * Splits evidence into items: each link is its own, and the words between links join into one
 * piece of text.
 *
 * @param words The words given, where a quoted argument is one word and keeps its spaces.
 * @returns The items, in the order given.
 */
export function parseEvidence(words: readonly string[]): EvidenceItem[] {
	const items: EvidenceItem[] = [];
	let text: string[] = [];

	const flush = () => {
		if (text.length) items.push({ kind: EvidenceKind.Text, content: text.join(" ") });
		text = [];
	};

	for (const word of words.map(word => word.trim()).filter(Boolean)) {
		const link = readLink(word);

		if (link) {
			flush();
			items.push({ kind: EvidenceKind.Link, content: link });
		} else {
			text.push(word);
		}
	}

	flush();
	return items;
}

/**
 * Checks evidence against {@link EVIDENCE_LIMITS}.
 *
 * @param items The evidence one command adds.
 * @returns The problem, or null when it's fine.
 */
export function checkEvidence(items: readonly EvidenceItem[]): EvidenceProblem | null {
	if (items.length > EVIDENCE_LIMITS.items) return "too_many";

	const tooLong = items.some(
		item =>
			item.content.length >
			(item.kind === EvidenceKind.Link ? EVIDENCE_LIMITS.link : EVIDENCE_LIMITS.text)
	);

	return tooLong ? "item_too_long" : null;
}
