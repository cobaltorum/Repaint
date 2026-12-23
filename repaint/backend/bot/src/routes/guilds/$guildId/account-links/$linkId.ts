import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { removeAccountLink } from "@lib/detection/managers/Dashboard.js";

/**
 * Removes a link between two accounts.
 */
export const DELETE = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ linkId: RecordIdParam }),
	handler: ({ context, params }) => removeAccountLink(context, params)
});
