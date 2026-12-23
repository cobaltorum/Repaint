import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { confirmAge } from "@lib/detection/managers/Dashboard.js";

/**
 * Confirms the viewer is old enough to see age-restricted content.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	input: z.object({ version: z.number().int().min(1).max(1_000_000) }),
	handler: ({ context, input }) => confirmAge(context, input)
});
