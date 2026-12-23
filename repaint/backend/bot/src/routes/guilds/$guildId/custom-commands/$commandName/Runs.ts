import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getCustomCommandRuns } from "@lib/custom-commands/Runs.js";

/**
 * Lists a custom command's recent runs.
 */
export const GET = createRoute({
	access: "settings",
	params: z.object({ commandName: z.string().regex(/^[a-z0-9-]{1,32}$/) }),
	handler: ({ context, params }) => getCustomCommandRuns(context, params)
});
