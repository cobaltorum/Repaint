import { createFileRoute } from "@tanstack/react-router";

/**
 * The server's home. The server's layout draws it, so switching to and from it animates.
 */
export const Route = createFileRoute("/_app/$guildId/")({
	component: () => null
});
