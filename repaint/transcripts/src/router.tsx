import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";

import { routeTree } from "./routeTree.gen";

/**
 * Creates a request-local router with nonce-compatible hydration.
 *
 * @returns The viewer router configured with generated routes and the current request's CSP nonce.
 */
export function getRouter() {
	const context = getGlobalStartContext() as { cspNonce?: string } | undefined;
	return createRouter({ routeTree, defaultPreload: false, ssr: { nonce: context?.cspNonce } });
}

declare module "@tanstack/react-router" {
	interface Register {
		/** The viewer router, independent of the dashboard. */
		router: ReturnType<typeof getRouter>;
	}
}
