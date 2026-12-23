import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { reviewReport } from "@lib/Queue.js";

/**
 * Resolves or disregards a report. Reports keep their own reviewer roles, which the handler checks.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ reportId: RecordIdParam }),
	input: z.object({ action: z.enum(["resolve", "disregard"]) }),
	handler: ({ context, params, input }) => reviewReport(context, { ...params, ...input })
});
