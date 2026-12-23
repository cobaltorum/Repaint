import { DASHBOARD_CASE_PUNISHMENTS } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { punishCaseMemberFromDashboard } from "@lib/detection/managers/Dashboard.js";

/**
 * Punishes a case's member.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ caseId: RecordIdParam }),
	input: z.object({
		action: z.enum(DASHBOARD_CASE_PUNISHMENTS),
		reason: z.string().max(1_024).nullable(),
		duration: z.string().max(32).nullable()
	}),
	handler: ({ context, params, input }) =>
		punishCaseMemberFromDashboard(context, { ...params, ...input })
});
