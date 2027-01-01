import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";

import { routeTree } from "./routeTree.gen";

/** The sections in the bar's order, so a page change can move the way the bar reads. */
const ORDER = ["", "sql", "servers", "keys", "erasure", "audit"];

/**
 * Where a path's section sits in the bar.
 *
 * @param pathname The path.
 * @returns Its place, from 0.
 */
function placeOf(pathname: string): number {
	return Math.max(ORDER.indexOf(pathname.split("/")[1] ?? ""), 0);
}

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
		// Pages swap in one view transition, so the old one leaves before the new one arrives.
		defaultViewTransition: {
			types: ({ fromLocation, toLocation, pathChanged }) =>
				pathChanged && fromLocation
					? [
							placeOf(toLocation.pathname) < placeOf(fromLocation.pathname)
								? "page-back"
								: "page-onward"
						]
					: false
		},
		ssr: { nonce: startContext?.cspNonce }
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
