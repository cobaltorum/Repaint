import type { SiteLinks } from "./Site";

/**
 * Finds the site's links in the root route's loader data, for a page's head.
 *
 * @param matches The matched routes, root first.
 * @returns The site's origin.
 */
export function originOf(matches: readonly { readonly loaderData?: unknown }[]): string {
	return (matches[0]?.loaderData as SiteLinks | undefined)?.origin ?? "https://paint.blue";
}
