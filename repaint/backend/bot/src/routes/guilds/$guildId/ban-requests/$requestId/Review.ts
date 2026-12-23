import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { reviewBanRequest } from "@lib/Queue.js";

/**
 * Accepts, denies or disregards a ban request, as one of its reviewers.
 */
export const POST = createRoute({
	access: "moderation",
	fresh: true,
	params: z.object({ requestId: RecordIdParam }),
	input: z.object({
		action: z.enum(["accept", "deny", "disregard"]),
		reason: z.string().max(1_024).nullable()
	}),
	handler: ({ context, params, input }) => reviewBanRequest(context, { ...params, ...input })
});
