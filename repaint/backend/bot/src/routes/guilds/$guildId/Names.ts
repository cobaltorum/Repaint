import { z } from "zod";
import { createRoute, Snowflake } from "@lib/DashboardApi.js";
import { readPeople } from "@lib/People.js";

/**
 * Names the people a page was sent without names for, since asking Discord can take a while.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({
		userIds: z.array(Snowflake).min(1).max(100)
	}),
	handler: ({ context, input }) => readPeople(context.guild.id, input.userIds)
});
