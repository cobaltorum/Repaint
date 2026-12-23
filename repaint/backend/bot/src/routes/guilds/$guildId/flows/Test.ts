import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { testFlows } from "@lib/detection/managers/Dashboard.js";

/**
 * Tests detection flows against sample content.
 */
export const POST = createRoute({
	access: "settings",
	input: z.object({ detection: z.string().max(262_144) }),
	handler: ({ context, input }) => testFlows(context, input)
});
