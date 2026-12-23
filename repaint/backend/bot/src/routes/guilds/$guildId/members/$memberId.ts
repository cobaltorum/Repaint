import { DashboardMemberQuery } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute, Snowflake } from "@root/DashboardApi.js";
import { getMember } from "@lib/Members.js";

/**
 * Reads one section of a member's history.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ memberId: Snowflake }),
	input: DashboardMemberQuery.omit({ memberId: true }),
	handler: ({ context, params, input }) => getMember(context, { query: { ...params, ...input } })
});
