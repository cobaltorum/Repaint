import { createFileRoute } from "@tanstack/react-router";
import { parseLiveSearch, type LiveSearch } from "@/lib/ModerationDashboard";

/**
 * Deep links the Live page, with its chart and feed choices. The moderation layout shows the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/live")({
	validateSearch: (search: Record<string, unknown>): LiveSearch => parseLiveSearch(search)
});
