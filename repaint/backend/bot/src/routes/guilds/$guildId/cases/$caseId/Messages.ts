import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { deleteCaseMessages } from "@lib/detection/managers/Dashboard.js";

/**
 * Deletes a case's messages.
 */
export const DELETE = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ caseId: RecordIdParam }),
	handler: ({ context, params }) => deleteCaseMessages(context, params)
});
