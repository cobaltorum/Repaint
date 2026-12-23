import { DashboardCaseQuery } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getCases } from "@lib/detection/managers/Dashboard.js";

/**
 * Lists a page of detection cases.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({ query: DashboardCaseQuery }),
	handler: ({ context, input }) => getCases(context, input)
});
