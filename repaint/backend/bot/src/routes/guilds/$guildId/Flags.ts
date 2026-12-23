import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { flag } from "@lib/detection/managers/Dashboard.js";

/**
 * Flags a user or message to a flow by hand.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	input: z.object({
		flowId: z.string().max(32),
		target: z.string().max(200),
		reason: z.string().max(500).nullable()
	}),
	handler: ({ context, input }) => flag(context, input)
});
