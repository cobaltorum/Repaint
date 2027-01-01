import styles from "@/styles/discord.css?inline";

/** A Skyra element, with Lit's promise for when it has rendered. */
interface DiscordElement extends HTMLElement {
	readonly updateComplete: Promise<unknown>;
}

/** One sheet, shared by every Skyra element on the page. */
let themeSheet: CSSStyleSheet | undefined;

/**
 * Adds the site's fixes (styles/discord.css) inside a Skyra element's shadow root, the way the
 * transcript viewer does.
 *
 * @param element The mounted element, or null when React lets go of it.
 */
export function applyDiscordTheme(element: DiscordElement | null): void {
	if (!element) return;

	themeSheet ??= new CSSStyleSheet();
	if (themeSheet.cssRules.length === 0) themeSheet.replaceSync(styles);
	const sheet = themeSheet;

	void element.updateComplete.then(() => {
		const root = element.shadowRoot;
		if (!element.isConnected || !root || root.adoptedStyleSheets.includes(sheet)) return;
		root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
	});
}
