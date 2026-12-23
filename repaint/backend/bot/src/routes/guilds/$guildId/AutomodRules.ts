import { createRoute } from "@lib/DashboardApi.js";
import { getNativeAutoModRules } from "@lib/Automod.js";

/**
 * Lists the server's native AutoMod rules.
 */
export const GET = createRoute({
	access: "settings",
	handler: ({ context }) => getNativeAutoModRules(context)
});
