import { z } from "zod";
import { createRoute } from "@lib/DashboardApi.js";
import { previewKey } from "@lib/Settings.js";

/**
 * Says what a plan key would give the server. It's a POST so the code travels in the body, never
 * the URL.
 */
export const POST = createRoute({
	access: "settings",
	fresh: true,
	input: z.object({ code: z.string().min(1).max(64) }),
	handler: ({ context, input }) => previewKey(context, input)
});
