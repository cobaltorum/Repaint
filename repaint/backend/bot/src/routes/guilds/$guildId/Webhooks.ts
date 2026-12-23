import { z } from "zod";
import { createRoute, Snowflake } from "@lib/DashboardApi.js";
import { createWebhook } from "@lib/Settings.js";

/**
 * Makes or reuses a webhook for a log channel.
 */
export const POST = createRoute({
	access: "settings",
	fresh: true,
	input: z.object({ channelId: Snowflake, ageRestricted: z.boolean().optional() }),
	handler: ({ context, input }) => createWebhook(context, input)
});
