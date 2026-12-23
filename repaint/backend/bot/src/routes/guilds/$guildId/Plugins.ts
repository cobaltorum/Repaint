import { createRoute } from "@root/DashboardApi.js";
import { getPlugins } from "@lib/plugins/Plugins.js";

/**
 * Reads the server's plugin apps and their keys.
 */
export const GET = createRoute({
	access: "settings",
	handler: ({ context }) => getPlugins(context)
});
