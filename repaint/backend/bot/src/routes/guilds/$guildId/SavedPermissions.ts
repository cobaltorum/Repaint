import { createRoute } from "@root/DashboardApi.js";
import { getSavedPermissions } from "@lib/MigrationLock.js";

/**
 * Reads the v1 commands' saved permissions, for syncing before the server unlocks.
 */
export const GET = createRoute({
	access: "settings",
	fresh: true,
	shouldAllowLocked: true,
	handler: ({ context }) => getSavedPermissions(context)
});
