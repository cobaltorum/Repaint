import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";

import { routeTree } from "./routeTree.gen";

/**
 * Which dashboard a path is in, if any.
 */
function dashboardOf(path: string): "settings" | "moderation" | null {
	if (/^\/moderation\/\d/.test(path)) return "moderation";

	return /^\/\d/.test(path) ? "settings" : null;
}

/**
 * Slides the screen when moving between the settings and the moderation dashboard, Back included.
 * Browsers that can't tell transitions apart would fade every page, so they get none.
 */
const CROSSING = {
	types: ({
		fromLocation,
		toLocation
	}: {
		readonly fromLocation?: { readonly pathname: string };
		readonly toLocation: { readonly pathname: string };
	}) => {
		const from = dashboardOf(fromLocation?.pathname ?? "");
		const to = dashboardOf(toLocation.pathname);

		return from && to && from !== to ? [`to-${to}`] : (false as const);
	}
};

/**
 * Builds the router. The CSP nonce from the request reaches the scripts it renders.
 *
 * @returns The router.
 */
export function getRouter() {
	const startContext = getGlobalStartContext() as { cspNonce?: string } | undefined;

	return createRouter({
		routeTree,
		scrollRestoration: true,
		defaultPreload: "intent",
		defaultViewTransition:
			typeof window !== "undefined" &&
			window.CSS?.supports("selector(:active-view-transition-type(a))")
				? CROSSING
				: undefined,
		ssr: { nonce: startContext?.cspNonce }
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
