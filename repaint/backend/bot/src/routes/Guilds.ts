import { z } from "zod";
import { createRoute, Snowflake } from "@root/DashboardApi.js";
import { getGuilds } from "@lib/Dashboard.js";

/**
 * Says which of the given guilds the bot has, for the server selector.
 */
export const POST = createRoute({
	access: "service",
	gathered: true,
	input: z.object({ guildIds: z.array(Snowflake).max(250) }),
	handler: ({ input }) => getGuilds(input)
});
