import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { moveCase } from "@lib/detection/managers/Dashboard.js";

/**
 * Moves a case to another flow.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ caseId: RecordIdParam }),
	input: z.object({ flowId: z.string().max(32) }),
	handler: ({ context, params, input }) => moveCase(context, { ...params, ...input })
});
