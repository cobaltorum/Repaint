import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getConfig, saveConfig } from "@lib/Settings.js";

/**
 * Reads the server's config.
 */
export const GET = createRoute({
	access: "settings",
	shouldAllowLocked: true,
	handler: ({ context }) => getConfig(context)
});

/**
 * Saves the server's config, if nobody saved it since the revision the editor loaded.
 */
export const PUT = createRoute({
	access: "settings",
	input: z.object({ config: z.unknown(), revision: z.string().regex(/^[a-f0-9]{64}$/) }),
	handler: ({ context, input }) => saveConfig(context, input)
});
