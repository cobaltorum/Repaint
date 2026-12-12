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
		defaultPreload: "intent",
		ssr: { nonce: startContext?.cspNonce }
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
