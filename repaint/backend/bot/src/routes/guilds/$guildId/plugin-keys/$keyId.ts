import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { revokePluginKey } from "@lib/plugins/Plugins.js";

/**
 * Revokes a plugin key.
 */
export const DELETE = createRoute({
	access: "settings",
	fresh: true,
	params: z.object({ keyId: z.string().regex(/^[a-z0-9]{8,32}$/) }),
	handler: ({ context, params }) => revokePluginKey(context, params)
});
