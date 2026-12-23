import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { deleteReportedMessage } from "@lib/Queue.js";

/**
 * Deletes the reported message, or the one it replied to.
 */
export const DELETE = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ reportId: RecordIdParam }),
	input: z.object({ which: z.enum(["original", "reference"]) }),
	handler: ({ context, params, input }) =>
		deleteReportedMessage(context, { ...params, ...input })
});
