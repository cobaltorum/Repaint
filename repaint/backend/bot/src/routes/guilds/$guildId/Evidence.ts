import { DashboardEvidenceFilter } from "@repaint/dashboard-contracts";
import { z } from "zod";
import { createRoute, RecordId } from "@root/DashboardApi.js";
import { getEvidence, deleteEvidence } from "@lib/infractions/EvidenceViews.js";

/**
 * Reads a page of evidence.
 */
export const GET = createRoute({
	access: "moderation",
	input: z.object({
		filter: DashboardEvidenceFilter,
		page: z.number().int().min(1).max(100_000)
	}),
	handler: ({ context, input }) => getEvidence(context, input)
});

/**
 * Deletes evidence. It takes the evidence manager roles, which the handler checks with Discord.
 */
export const DELETE = createRoute({
	access: "moderation",
	fresh: true,
	input: z.object({ ids: z.array(RecordId).min(1).max(100) }),
	handler: ({ context, input }) => deleteEvidence(context, input)
});
