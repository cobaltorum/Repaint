import { createFileRoute } from "@tanstack/react-router";

import { ServerPicker } from "@/components/ServerPicker";

/**
 * Home: the servers the user can open, and those they can add Repaint to.
 */
export const Route = createFileRoute("/_app/")({
	component: () => <ServerPicker area="settings" />
});
