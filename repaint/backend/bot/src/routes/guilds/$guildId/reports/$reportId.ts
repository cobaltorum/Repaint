import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { getReport } from "@lib/Queue.js";

/**
 * Reads one report.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ reportId: RecordIdParam }),
	handler: ({ context, params }) => getReport(context, params)
});
