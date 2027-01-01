import { createFileRoute } from "@tanstack/react-router";
import { parseAuditSearch, type AuditSearch } from "@/lib/ModerationDashboard";

/**
 * Deep links the audit log, with its filters and page. The moderation layout shows the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/audit")({
	validateSearch: (search: Record<string, unknown>): AuditSearch => parseAuditSearch(search)
});
