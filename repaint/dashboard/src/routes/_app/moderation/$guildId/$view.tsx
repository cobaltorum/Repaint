import { createFileRoute, redirect } from "@tanstack/react-router";
import { CASE_VIEWS, parseCaseSearch, type CaseSearch } from "@/lib/ModerationDashboard";

/**
 * Deep links the Queue and Cases, with their filters, page, and open case. The moderation layout shows the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/$view")({
	validateSearch: (search: Record<string, unknown>): CaseSearch => parseCaseSearch(search),
	beforeLoad: ({ params }) => {
		if (!CASE_VIEWS.some(view => view === params.view))
			throw redirect({
				to: "/moderation/$guildId/$view",
				params: { guildId: params.guildId, view: "queue" },
				search: {},
				replace: true
			});
	}
});
