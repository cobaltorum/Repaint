import type { GuideSection } from "./Headings";
import { slugify } from "./Headings";
import { PAGES, sectionOf } from "./Navigation";
import { COMMANDS, commandTitle } from "./Reference";
import variables from "./reference/variables.json";

/**
 * Something the search can find.
 */
export interface SearchEntry {
	/** Its address. */
	readonly href: string;
	readonly title: string;
	/** Where it is, such as `Moderation › Evidence`. */
	readonly trail: string;
	readonly text: string;
	/** Other words for it. */
	readonly keywords: string;
	/** How much it counts for over an equal match: whole pages and commands come first. */
	readonly boost: number;
}

/**
 * A search result, with the part of its text that matched.
 */
export interface SearchResult extends SearchEntry {
	readonly excerpt: string;
}

/** Each guide's text, in parts. This whole file is only downloaded once someone searches. */
const SECTIONS = import.meta.glob<readonly GuideSection[]>("./pages/**/*.mdx", {
	query: "?sections",
	import: "default",
	eager: true
});

/** The most results shown. */
const MAX_RESULTS = 24;

/** How much of a result's text is shown. */
const EXCERPT_LENGTH = 130;

const ENTRIES: readonly SearchEntry[] = [
	...PAGES.flatMap(page => {
		const trail = sectionOf(page.slug)?.title ?? "";

		return (SECTIONS[`./pages/${page.slug}.mdx`] ?? []).map(section => ({
			href: `/docs/${page.slug}${section.id ? `#${section.id}` : ""}`,
			title: section.title ?? page.title,
			trail: section.id ? `${trail} › ${page.title}` : trail,
			text: section.id ? section.text : `${page.description} ${section.text}`,
			keywords: section.id ? "" : (page.keywords ?? ""),
			boost: section.id ? 0 : 15
		}));
	}),
	...COMMANDS.map(command => ({
		href: `/docs/commands/${slugify(command.name)}`,
		title: commandTitle(command),
		trail: "Commands",
		text: command.description,
		keywords: `${command.name.replaceAll("-", " ")} ${command.aliases.join(" ")}`,
		boost: 20
	})),
	...Object.values(variables)
		.flat()
		.filter(
			(variable, index, all) =>
				all.findIndex(other => other.name === variable.name) === index
		)
		.map(variable => ({
			href: "/docs/messages/variables",
			title: variable.name,
			trail: "Variables",
			text: variable.description,
			keywords: "",
			boost: -20
		}))
];

/**
 * Searches the docs. Every word has to match somewhere, and where it matches decides the order:
 * titles first, then what something is also called, then its text.
 *
 * @param query What was typed.
 * @returns The best matches, best first.
 */
export function searchDocs(query: string): SearchResult[] {
	const phrase = query.toLowerCase().trim().replace(/^[/!]/, "");
	const words = phrase.split(/\s+/).filter(Boolean);
	if (!words.length) return [];

	return ENTRIES.map(entry => ({ entry, score: scoreEntry(entry, phrase, words) }))
		.filter(({ score }) => score > 0)
		.sort((left, right) => right.score - left.score)
		.slice(0, MAX_RESULTS)
		.map(({ entry }) => ({ ...entry, excerpt: excerptOf(entry.text, words) }));
}

/**
 * Scores how well something matches.
 *
 * @param entry What's being checked.
 * @param phrase The whole query, in lowercase.
 * @param words Its words.
 * @returns The score, or 0 when a word matches nowhere.
 */
function scoreEntry(entry: SearchEntry, phrase: string, words: readonly string[]): number {
	const title = entry.title.toLowerCase().replace(/^\//, "");
	const trail = entry.trail.toLowerCase();
	const keywords = entry.keywords.toLowerCase();
	const text = entry.text.toLowerCase();
	let score = title === phrase ? 100 : title.startsWith(phrase) ? 50 : 0;

	if (words.length > 1 && text.includes(phrase)) score += 25;

	for (const word of words) {
		const points = startsWord(title, word)
			? 30
			: title.includes(word)
				? 15
				: startsWord(keywords, word)
					? 22
					: trail.includes(word)
						? 8
						: startsWord(text, word)
							? 6
							: text.includes(word)
								? 2
								: 0;
		if (!points) return 0;

		score += points;
	}

	return Math.max(score + entry.boost, 1);
}

/**
 * Checks whether a word in some text starts with the given letters.
 *
 * @param text The text, in lowercase.
 * @param word The letters.
 * @returns Whether one does.
 */
function startsWord(text: string, word: string): boolean {
	for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1))
		if (at === 0 || !/[a-z0-9]/.test(text[at - 1]!)) return true;

	return false;
}

/**
 * Cuts the part of a text around the first word that matched.
 *
 * @param text The text.
 * @param words The words searched for.
 * @returns A line of it.
 */
function excerptOf(text: string, words: readonly string[]): string {
	const lower = text.toLowerCase();
	const first = Math.min(...words.map(word => lower.indexOf(word)).filter(at => at >= 0));
	if (!Number.isFinite(first) || first < EXCERPT_LENGTH - 40)
		return text.length > EXCERPT_LENGTH
			? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…`
			: text;

	const start = text.indexOf(" ", first - 50) + 1;
	const part = text.slice(start, start + EXCERPT_LENGTH).trimEnd();

	return `…${part}${start + EXCERPT_LENGTH < text.length ? "…" : ""}`;
}
