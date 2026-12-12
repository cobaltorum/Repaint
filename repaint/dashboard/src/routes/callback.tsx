import { createFileRoute, redirect } from "@tanstack/react-router";

import { completeDiscordOAuth } from "../server/Auth";

/**
 * Search parameters returned by Discord's OAuth2 authorization page.
 */
interface CallbackSearch {
	/** The authorization code issued by Discord. */
	readonly code?: string;

	/** The request-bound OAuth2 state returned by Discord. */
	readonly state?: string;

	/** Whether Discord rejected the authorization request. */
	readonly denied: boolean;
}

/**
 * Completes Discord authentication and returns to the editor.
 */
export const Route = createFileRoute("/callback")({
	validateSearch,
	loaderDeps: ({ search }) => search,
	loader: async ({ deps }) => {
		if (deps.denied || !deps.code || !deps.state) {
			throw redirect({ to: "/login", search: { error: "discord" } });
		}

		let returnPath: string | null;

		try {
			returnPath = await completeDiscordOAuth({
				data: { code: deps.code, state: deps.state }
			});
		} catch {
			// Discord, or Repaint's own setup, refused the sign-in; the server function logs why.
			throw redirect({ to: "/login", search: { error: "discord" } });
		}

		if (returnPath === null) throw redirect({ to: "/login", search: { error: "expired" } });

		throw redirect({ href: returnPath });
	},
	component: AuthenticationCallback
});

/**
 * Renders a fallback while Discord authentication is completed.
 *
 * @returns A minimal authentication status page.
 */
function AuthenticationCallback() {
	return (
		<main className="grid min-h-dvh place-items-center">
			<p className="text-lg text-muted-foreground">Completing sign in…</p>
		</main>
	);
}

/**
 * Validates the OAuth2 callback search parameters.
 *
 * @param search The untrusted route search parameters.
 * @returns The validated callback search parameters.
 */
function validateSearch(search: Record<string, unknown>): CallbackSearch {
	return {
		code: typeof search.code === "string" ? search.code : undefined,
		state: typeof search.state === "string" ? search.state : undefined,
		denied: typeof search.error === "string"
	};
}
