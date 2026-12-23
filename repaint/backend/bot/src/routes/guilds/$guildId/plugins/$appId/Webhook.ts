import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { setPluginWebhook, removePluginWebhook } from "@lib/plugins/Plugins.js";

/**
 * Sets an app's webhook.
 */
export const PUT = createRoute({
	access: "settings",
	fresh: true,
	params: z.object({ appId: z.string().regex(/^(?:own\.)?[a-z][a-z0-9_]{1,31}$/) }),
	input: z.object({ url: z.string().min(1).max(500) }),
	handler: ({ context, params, input }) => setPluginWebhook(context, { ...params, ...input })
});

/**
 * Removes an app's webhook.
 */
export const DELETE = createRoute({
	access: "settings",
	fresh: true,
	params: z.object({ appId: z.string().regex(/^(?:own\.)?[a-z][a-z0-9_]{1,31}$/) }),
	handler: ({ context, params }) => removePluginWebhook(context, params)
});
