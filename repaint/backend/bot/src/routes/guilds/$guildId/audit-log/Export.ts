import { DashboardAuditFilter } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute } from "@root/DashboardApi.js";
import { exportAuditLog } from "@lib/AuditViews.js";

/**
 * Exports the audit log.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({ filter: DashboardAuditFilter }),
	handler: ({ context, input }) => exportAuditLog(context, input)
});
