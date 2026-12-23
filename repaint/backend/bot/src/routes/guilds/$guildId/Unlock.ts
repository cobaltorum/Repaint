import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { unlockServer } from "@lib/MigrationLock.js";

/**
 * Unlocks a server moved from v1, after syncing its commands' permissions unless told not to.
 */
export const POST = createRoute({
	access: "settings",
	fresh: true,
	shouldAllowLocked: true,
	input: z.object({ shouldSkipSync: z.boolean().default(false) }),
	handler: ({ context, input }) => unlockServer(context, input)
});
