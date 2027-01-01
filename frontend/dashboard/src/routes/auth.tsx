import { createFileRoute, redirect } from "@tanstack/react-router";

import { beginDiscordOAuth } from "../server/Auth";

/**
 * Starts Discord authentication for the configuration editor.
 */
export const Route = createFileRoute("/auth")({
	loader: async () => {
		const authorizationUrl = await beginDiscordOAuth();
		throw redirect({ href: authorizationUrl });
	},
	component: AuthenticationRedirect
});

/**
 * Renders a fallback while the browser leaves for Discord.
 *
 * @returns A minimal authentication status page.
 */
function AuthenticationRedirect() {
	return (
		<main className="grid min-h-dvh place-items-center">
			<p className="text-lg text-muted-foreground">Opening Discord…</p>
		</main>
	);
}
