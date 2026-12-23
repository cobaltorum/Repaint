import { createRoute } from "@root/DashboardApi.js";
import { getGuildState } from "@lib/Dashboard.js";

/**
 * Reads the guild's identity, channels and roles. They count as settings, since they name private channels.
 */
export const GET = createRoute({
	access: "settings",
	shouldAllowLocked: true,
	handler: ({ context }) => getGuildState(context)
});
