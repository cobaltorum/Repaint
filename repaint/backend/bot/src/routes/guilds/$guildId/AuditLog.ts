import { DashboardAuditFilter } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { getAuditLog } from "@lib/AuditViews.js";

/**
 * Reads a page of the audit log.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({ filter: DashboardAuditFilter, page: z.number().int().min(1).max(100_000) }),
	handler: ({ context, input }) => getAuditLog(context, input)
});
