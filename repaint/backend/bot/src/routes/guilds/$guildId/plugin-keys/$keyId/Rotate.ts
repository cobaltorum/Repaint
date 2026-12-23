import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { rotatePluginKey } from "@lib/plugins/Plugins.js";

/**
 * Replaces a plugin key, keeping the old one working for a while.
 */
export const POST = createRoute({
	access: "settings",
	fresh: true,
	params: z.object({ keyId: z.string().regex(/^[a-z0-9]{8,32}$/) }),
	input: z.object({ overlapHours: z.number().int().min(0).max(720) }),
	handler: ({ context, params, input }) => rotatePluginKey(context, { ...params, ...input })
});
