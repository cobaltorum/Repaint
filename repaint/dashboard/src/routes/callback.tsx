import { Navigate, createFileRoute, redirect } from "@tanstack/react-router";

import { syncedServer } from "@/lib/PermissionSync";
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
 * Completes Discord authentication and returns to the editor, or goes on with syncing a server's
 * command permissions from v1.
 */
export const Route = createFileRoute("/callback")({
	validateSearch,
	loaderDeps: ({ search }) => search,
	// A code works once, so it's never sent again.
	staleTime: Infinity,
	loader: async ({ deps }) => {
		const guildId = syncedServer(deps.state);

		if (guildId && deps.state) {
			if (deps.denied || !deps.code)
				throw redirect({
					to: "/$guildId/$page",
					params: { guildId, page: "commands" }
				});

			return { guildId, code: deps.code, state: deps.state };
		}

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
 * Goes on to the Commands page, which finishes the sync and shows how far it is. Discord's code goes
 * along in the history entry's state, out of the address. A sign-in never shows this: it goes on to
 * its page.
 */
function AuthenticationCallback() {
	const { guildId, code, state } = Route.useLoaderData();

	return (
		<Navigate
			to="/$guildId/$page"
			params={{ guildId, page: "commands" }}
			state={{ permissionSync: { code, state } }}
			replace
		/>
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
