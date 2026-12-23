import { DashboardLiveQuery } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getLive } from "@lib/live/Live.js";

/**
 * Reads what is happening in the server now.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({ query: DashboardLiveQuery }),
	handler: ({ context, input }) => getLive(context, input)
});
