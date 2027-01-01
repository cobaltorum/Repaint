/**
 * A heading in a guide.
 */
export interface Heading {
	readonly id: string;
	readonly title: string;
	/** 2 for a section, 3 for a part of one. */
	readonly depth: number;
}

/**
 * Turns a heading into the ID its address ends in.
 *
 * @param text The heading's text.
 * @returns The ID, such as `stop-a-raid`.
 */
export function slugify(text: string): string {
	return text
		.toLowerCase()
		.replace(/['’`]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

/**
 * Lists a guide's sections from its source.
 *
 * @param source The guide's MDX.
 * @returns Its second and third level headings, in order.
 */
export function listHeadings(source: string): Heading[] {
	return [...withoutCode(source).matchAll(/^(#{2,3}) (.+)$/gm)].map(match => {
		const title = match[2]!.replaceAll("`", "").trim();

		return { id: slugify(title), title, depth: match[1]!.length };
	});
}

/**
 * Blanks out code blocks, whose lines can look like headings.
 *
 * @param source The guide's MDX.
 * @returns The source without them.
 */
export function withoutCode(source: string): string {
	return source.replace(/^```[\s\S]*?^```$/gm, "");
}

/**
 * A part of a guide the search can find: the text before its first heading, or under one.
 */
export interface GuideSection {
	/** The heading's ID, or null for the text before the first one. */
	readonly id: string | null;
	readonly title: string | null;
	readonly text: string;
}

/**
 * Splits a guide into the parts the search finds, as plain text.
 *
 * @param source The guide's MDX.
 * @returns Its parts, in order.
 */
export function listSections(source: string): GuideSection[] {
	const [intro = "", ...rest] = source.split(/^(?=#{2,3} )/m);

	return [
		{ id: null, title: null, text: plainText(intro) },
		...rest.map(part => {
			const [line = "", ...lines] = part.split("\n");
			const title = line.replace(/^#+ /, "").replaceAll("`", "").trim();

			return { id: slugify(title), title, text: plainText(lines.join("\n")) };
		})
	].filter(section => section.title || section.text);
}

/**
 * Strips Markdown and component tags, keeping the words a component shows from its attributes.
 *
 * @param source MDX.
 * @returns Its words.
 */
function plainText(source: string): string {
	return source
		.replace(/^```\w*$/gm, "")
		.replace(/<\/?[A-Za-z][^>]*>/g, tag =>
			[...tag.matchAll(/(?:name|title|path|reason|initial)="([^"]*)"/g)]
				.map(match => ` ${match[1]}. `)
				.join("")
		)
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/\\([{}<])/g, "$1")
		.replace(/[*`|]|^\s*[-#>]+\s|^\s*\|?[-: |]+\|?$/gm, " ")
		.replace(/\s+/g, " ")
		.trim();
}
