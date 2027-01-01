import { createFileRoute } from "@tanstack/react-router";

import { ServerPicker } from "@/components/ServerPicker";

/**
 * The servers whose moderation dashboard the user can open.
 */
export const Route = createFileRoute("/_app/moderation/")({
	component: () => <ServerPicker area="moderation" />
});
