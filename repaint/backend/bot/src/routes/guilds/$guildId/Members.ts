import { DashboardMemberSearch } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { searchMembers } from "@lib/Members.js";

/**
 * Searches the server's members.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({ search: DashboardMemberSearch }),
	handler: ({ context, input }) => searchMembers(context, input)
});
