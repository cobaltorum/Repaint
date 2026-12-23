import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { getReviewPlan } from "@lib/detection/managers/Dashboard.js";

/**
 * Says what reviewing a case would do. Opening the moderation dashboard doesn't make anyone a reviewer, so the handler checks that too.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ caseId: RecordIdParam }),
	handler: ({ context, params }) => getReviewPlan(context, params)
});
