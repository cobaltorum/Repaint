import { DASHBOARD_CASE_VERDICTS } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { reviewCase } from "@lib/detection/managers/Dashboard.js";

/**
 * Confirms or dismisses a case.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ caseId: RecordIdParam }),
	input: z.object({
		verdict: z.enum(DASHBOARD_CASE_VERDICTS),
		expected: z.enum(["full", "deletions_only"]).optional()
	}),
	handler: ({ context, params, input }) => reviewCase(context, { ...params, ...input })
});
