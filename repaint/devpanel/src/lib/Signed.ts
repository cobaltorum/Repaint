import { getSigned } from "@/server/Auth";
import type { Signed } from "@/server/Session";

/** Who's signed in, as the browser last heard. Never kept on the server, which serves everyone. */
let known: Signed | null = null;

/**
 * Gets who's signed in for the layout. In the browser, a tab switch reuses the last answer and
 * checks again in the background, so it doesn't wait on the session store first. Every server
 * function still checks the session itself.
 *
 * @returns The developer, or null when nobody is fully signed in.
 */
export async function loadSigned(): Promise<Signed | null> {
	if (typeof window === "undefined") return getSigned();

	if (known) {
		void getSigned().then(
			next => (known = next),
			() => undefined
		);

		return known;
	}

	known = await getSigned();

	return known;
}

/**
 * Drops the remembered answer, for when signing in, unlocking or signing out changes it.
 */
export function forgetSigned(): void {
	known = null;
}
