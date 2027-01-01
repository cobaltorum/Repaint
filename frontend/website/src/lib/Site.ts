import { createServerFn } from "@tanstack/react-start";

/**
 * Where the site's links go, read from the server's environment on each render.
 */
export interface SiteLinks {
	/** The site's own origin, for canonical and embed URLs. */
	readonly origin: string;
	/** The dashboard's origin. */
	readonly dashboard: string;
	/** The Plugin API's origin. */
	readonly api: string;
	/** Discord's install page for the bot, or null without an application ID. */
	readonly invite: string | null;
}

/**
 * The contact for most questions, and for anything legal.
 */
export const CONTACT_EMAIL = "contact@paint.blue";

/**
 * The contact for privacy and data requests, such as erasure.
 */
export const PRIVACY_EMAIL = "privacy@paint.blue";

/**
 * Reads the site's links from the environment.
 */
export const getSiteLinks = createServerFn({ method: "GET" }).handler((): SiteLinks => {
	const clientId = process.env.DISCORD_CLIENT_ID?.trim();

	return {
		origin: trimSlash(process.env.WEBSITE_ORIGIN ?? "https://paint.blue"),
		dashboard: trimSlash(process.env.DASHBOARD_ORIGIN ?? "https://dashboard.paint.blue"),
		api: trimSlash(process.env.API_ORIGIN ?? "https://api.paint.blue"),
		// Without extra parameters, Discord uses the install settings from the Developer Portal.
		invite: clientId ? `https://discord.com/oauth2/authorize?client_id=${clientId}` : null
	};
});

/**
 * Whether a path is a transcript's page, which has its own look and stricter headers.
 *
 * @param pathname The path.
 * @returns Whether it is.
 */
export function isTranscriptPath(pathname: string): boolean {
	return /^\/t\/[^/]+\/?$/.test(pathname);
}

/**
 * Removes a trailing slash, so paths can be appended.
 *
 * @param url The URL.
 * @returns The URL without a trailing slash.
 */
function trimSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/**
 * Builds a page's head: its title, and the description and embed tags Discord and other sites read
 * when a link is pasted.
 *
 * @param page The page's title, description, path, and the site's origin.
 * @returns The meta and link tags.
 */
export function pageHead(page: {
	readonly title: string;
	readonly description: string;
	readonly path: string;
	readonly origin: string;
}) {
	const url = `${page.origin}${page.path}`;
	// Discord and Cloudflare keep the image by its URL, so raise the number when it changes.
	const image = `${page.origin}/branding/embed.png?v=2`;

	return {
		meta: [
			{ title: page.title },
			{ name: "description", content: page.description },
			{ property: "og:type", content: "website" },
			{ property: "og:site_name", content: "Repaint" },
			{ property: "og:title", content: page.title },
			{ property: "og:description", content: page.description },
			{ property: "og:url", content: url },
			{ property: "og:image", content: image },
			{ property: "og:image:width", content: "1200" },
			{ property: "og:image:height", content: "630" },
			{ name: "twitter:card", content: "summary_large_image" },
			{ name: "twitter:title", content: page.title },
			{ name: "twitter:description", content: page.description },
			{ name: "twitter:image", content: image }
		],
		links: [{ rel: "canonical", href: url }]
	};
}
