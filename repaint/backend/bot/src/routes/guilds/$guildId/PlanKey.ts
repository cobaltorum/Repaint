import { z } from "zod";
import { createRoute } from "@lib/DashboardApi.js";
import { redeemKey } from "@lib/Settings.js";

/**
 * Redeems a plan key for the server. The code travels in the body, never the URL.
 */
export const POST = createRoute({
	access: "settings",
	fresh: true,
	input: z.object({ code: z.string().min(1).max(64) }),
	handler: ({ context, input }) => redeemKey(context, input)
});
