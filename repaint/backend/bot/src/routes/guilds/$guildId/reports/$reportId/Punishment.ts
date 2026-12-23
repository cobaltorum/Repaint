import { DASHBOARD_CASE_PUNISHMENTS } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { punishReportedMember } from "@lib/Queue.js";

/**
 * Punishes the reported member.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ reportId: RecordIdParam }),
	input: z.object({
		action: z.enum(DASHBOARD_CASE_PUNISHMENTS),
		reason: z.string().max(1_024).nullable(),
		duration: z.string().max(32).nullable()
	}),
	handler: ({ context, params, input }) => punishReportedMember(context, { ...params, ...input })
});
