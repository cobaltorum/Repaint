import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";

import { routeTree } from "./routeTree.gen";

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
		// The default key is the whole address, which would save a transcript's key in the browser.
		getScrollRestorationKey: location =>
			location.state.__TSR_key ?? location.pathname + location.searchStr,
		defaultPreload: "intent",
		ssr: { nonce: startContext?.cspNonce }
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
