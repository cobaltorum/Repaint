import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { removePatternLinks } from "@lib/detection/managers/Dashboard.js";

/**
 * Removes the account links an alt pattern made.
 */
export const DELETE = createRoute({
	access: "settings",
	params: z.object({ patternId: z.string().max(32) }),
	handler: ({ context, params }) => removePatternLinks(context, params)
});
