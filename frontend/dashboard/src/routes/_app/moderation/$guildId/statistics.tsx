import { createFileRoute } from "@tanstack/react-router";
import { DashboardStatisticsDays } from "@repaint/dashboard-contracts";

/**
 * Deep links the Statistics page, with its period. The moderation layout shows the page.
 */
export const Route = createFileRoute("/_app/moderation/$guildId/statistics")({
	validateSearch: (search: Record<string, unknown>): { days?: DashboardStatisticsDays } => {
		const days = DashboardStatisticsDays.safeParse(Number(search.days));

		return days.success ? { days: days.data } : {};
	}
});
