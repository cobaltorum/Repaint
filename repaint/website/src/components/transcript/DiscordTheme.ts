import styles from "@/styles/transcript-discord.css?inline";

/** A Skyra element exposing Lit's public update-completion promise. */
interface DiscordElement extends HTMLElement {
	/** Resolves after the element has created and updated its shadow root. */
	readonly updateComplete: Promise<unknown>;
}

/** One immutable theme sheet shared by every mounted Discord shadow root. */
let themeSheet: CSSStyleSheet | undefined;

/**
 * Applies the viewer's typography and layout fixes inside Skyra's shadow roots.
 *
 * @param element - The mounted Skyra element, or null when React releases its ref.
 * @remarks A shared adopted stylesheet avoids per-message style tags and hover event handlers.
 */
export function applyDiscordTheme(element: DiscordElement | null): void {
	if (!element) return;

	if (!themeSheet) {
		themeSheet = new CSSStyleSheet();
		themeSheet.replaceSync(styles);
	}

	const sheet = themeSheet;

	void element.updateComplete.then(() => {
		const root = element.shadowRoot;
		if (!element.isConnected || !root || root.adoptedStyleSheets.includes(sheet)) return;

		root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
	});
}
