import { createFileRoute } from "@tanstack/react-router";
import { parseOpenRecordSearch, type OpenRecordSearch } from "@/lib/ModerationDashboard";

/**
 * The moderation dashboard's first page, the Overview, with the case, report, or ban request it
 * has open. The moderation layout shows it.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/")({
	validateSearch: (search: Record<string, unknown>): OpenRecordSearch =>
		parseOpenRecordSearch(search)
});
