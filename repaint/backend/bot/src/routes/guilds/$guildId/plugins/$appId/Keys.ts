import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { createPluginKey } from "@lib/plugins/Plugins.js";

/**
 * Creates a key for an app. A key lets an app set flows going, so it takes the editor's access as it is now.
 */
export const POST = createRoute({
	access: "settings",
	fresh: true,
	params: z.object({ appId: z.string().regex(/^(?:own\.)?[a-z][a-z0-9_]{1,31}$/) }),
	input: z.object({
		name: z.string().trim().min(1).max(40),
		kinds: z.array(z.string().max(100)).max(30),
		requestsPerMinute: z.number().int().min(1).max(100_000).nullable()
	}),
	handler: ({ context, params, input }) => createPluginKey(context, { ...params, ...input })
});
