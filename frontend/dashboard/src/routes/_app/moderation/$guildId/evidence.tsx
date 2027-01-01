import { createFileRoute } from "@tanstack/react-router";
import { parseEvidenceSearch, type EvidenceSearch } from "@/lib/ModerationDashboard";

/**
 * Deep links the Evidence page, with its filters and page. The moderation layout shows the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/evidence")({
	validateSearch: (search: Record<string, unknown>): EvidenceSearch =>
		parseEvidenceSearch(search)
});
