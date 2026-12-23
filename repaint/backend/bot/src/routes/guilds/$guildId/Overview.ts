import { createRoute } from "@root/DashboardApi.js";
import { getOverview } from "@lib/live/Live.js";

/**
 * Reads the moderation dashboard's overview.
 */
export const GET = createRoute({
	access: "moderation",
	handler: ({ context }) => getOverview(context)
});
