import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getGuildAccess } from "@lib/Dashboard.js";

/**
 * Says what the user may do in the guild. It runs even when access is denied, since the denial is the answer.
 */
export const GET = createRoute({
	access: "settings",
	input: z.object({
		/**
		 * Skips users who couldn't have an explicit grant, for the server selector.
		 */
		grantsOnly: z.boolean().optional(),

		/**
		 * Checks Discord again instead of using cached membership and roles.
		 */
		fresh: z.boolean().optional()
	}),
	fresh: input => input.fresh === true,
	grantsOnly: input => input.grantsOnly === true,
	shouldAllowDenied: true,
	shouldAllowLocked: true,
	handler: ({ context }) => getGuildAccess(context)
});
