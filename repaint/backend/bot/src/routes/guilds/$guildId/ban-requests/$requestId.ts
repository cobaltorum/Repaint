import { z } from "zod";
import { createRoute, RecordIdParam } from "@root/DashboardApi.js";
import { getBanRequest } from "@lib/Queue.js";

/**
 * Reads one ban request.
 */
export const GET = createRoute({
	access: "moderation",
	params: z.object({ requestId: RecordIdParam }),
	handler: ({ context, params }) => getBanRequest(context, params)
});
