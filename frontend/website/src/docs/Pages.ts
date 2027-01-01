import type { MDXContent } from "mdx/types";
import type { Heading } from "./Headings";

/** Each guide's compiled text, loaded when it's opened. */
const GUIDES = import.meta.glob<MDXContent>("./pages/**/*.mdx", { import: "default" });

/** Each guide's headings. They're small, so the contents list never waits for them. */
const HEADINGS = import.meta.glob<readonly Heading[]>("./pages/**/*.mdx", {
	query: "?headings",
	import: "default",
	eager: true
});

/** A guide on its way, with the fields React's `use` reads so a loaded one never suspends. */
type LoadingGuide = Promise<MDXContent> & { status?: "fulfilled"; value?: MDXContent };

/** The guides opened so far. */
const LOADED = new Map<string, LoadingGuide>();

/**
 * Checks whether a guide exists.
 *
 * @param slug Its address under `/docs/`.
 * @returns Whether it does.
 */
export function hasGuide(slug: string): boolean {
	return fileOf(slug) in GUIDES;
}

/**
 * Loads a guide, once.
 *
 * @param slug Its address under `/docs/`.
 * @returns The component showing it.
 */
export function loadGuide(slug: string): Promise<MDXContent> {
	let guide = LOADED.get(slug);

	if (!guide) {
		const loading: LoadingGuide = GUIDES[fileOf(slug)]!().then(content => {
			loading.status = "fulfilled";
			loading.value = content;
			return content;
		});
		// A failed download is tried again the next time the page is opened.
		loading.catch(() => LOADED.delete(slug));
		LOADED.set(slug, (guide = loading));
	}

	return guide;
}

/**
 * Gets a guide's headings.
 *
 * @param slug Its address under `/docs/`.
 * @returns Its headings, in order.
 */
export function headingsOf(slug: string): readonly Heading[] {
	return HEADINGS[fileOf(slug)] ?? [];
}

/**
 * Gets a guide's file, as the imports above name it.
 *
 * @param slug Its address under `/docs/`.
 * @returns The path.
 */
function fileOf(slug: string): string {
	return `./pages/${slug}.mdx`;
}
