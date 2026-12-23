import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { getReportContent } from "@lib/Queue.js";

/**
 * Reads a report's content.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ reportId: RecordIdParam }),
	handler: ({ context, params }) => getReportContent(context, params)
});
