import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { testAltPattern } from "@lib/detection/managers/Dashboard.js";

/**
 * Tests an alt account pattern against some text.
 */
export const POST = createRoute({
	access: "settings",
	input: z.object({ pattern: z.string().max(1_024), text: z.string().max(8_000) }),
	handler: ({ context, input }) => testAltPattern(context, input)
});
