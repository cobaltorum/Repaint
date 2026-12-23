import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { getCaseContent } from "@lib/detection/managers/Dashboard.js";

/**
 * Reads a case's flagged content.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ caseId: RecordIdParam }),
	handler: ({ context, params }) => getCaseContent(context, params)
});
