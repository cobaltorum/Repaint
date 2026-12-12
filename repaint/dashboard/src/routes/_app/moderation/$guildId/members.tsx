import { createFileRoute } from "@tanstack/react-router";
import { parseMemberSearch, type MemberSearch } from "@/lib/ModerationDashboard";

/**
 * Deep links the Members page, with its member, section, page, and open case. The moderation layout shows the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/members")({
	validateSearch: (search: Record<string, unknown>): MemberSearch => parseMemberSearch(search)
});
