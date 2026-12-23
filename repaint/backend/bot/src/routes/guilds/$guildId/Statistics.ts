import { DashboardStatisticsDays } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getStatistics } from "@lib/Statistics.js";

/**
 * Reads the server's statistics over some days.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({ days: DashboardStatisticsDays }),
	handler: ({ context, input }) => getStatistics(context, input)
});
