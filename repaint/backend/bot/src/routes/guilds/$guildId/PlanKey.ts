import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { previewKey, redeemKey } from "@lib/Settings.js";

/**
 * Says what a plan key would give the server.
 */
export const GET = createRoute({
	access: "settings",
	input: z.object({ code: z.string().min(1).max(64) }),
	handler: ({ context, input }) => previewKey(context, input)
});

/**
 * Redeems a plan key for the server.
 */
export const POST = createRoute({
	access: "settings",
	input: z.object({ code: z.string().min(1).max(64) }),
	handler: ({ context, input }) => redeemKey(context, input)
});
