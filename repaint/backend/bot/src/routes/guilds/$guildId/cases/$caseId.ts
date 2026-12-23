import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { getCaseDetail } from "@lib/detection/managers/Dashboard.js";

/**
 * Reads one case.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ caseId: RecordIdParam }),
	handler: ({ context, params }) => getCaseDetail(context, params)
});
