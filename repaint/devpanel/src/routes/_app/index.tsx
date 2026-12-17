import { Link, createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Card, PageHeading } from "@/components/Panel";
import { cn } from "@/lib/Utils";
import { getOverview } from "@/server/Tools";

export const Route = createFileRoute("/_app/")({
	loader: () => getOverview(),
	component: Overview
});

/**
 * The overview: what needs attention first, then the figures worth a glance.
 *
 * @returns The page.
 */
function Overview(): ReactNode {
	const overview = Route.useLoaderData();
	const due = overview.nextDueAt ? new Date(overview.nextDueAt) : null;

	return (
		<>
			<PageHeading title="Overview" />
			<div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
				<Figure
					label="Erasure requests waiting"
					value={overview.pendingErasures}
					tone={
						overview.overdueErasures
							? "danger"
							: overview.pendingErasures
								? "warning"
								: "calm"
					}
					to="/erasure"
				>
					{overview.overdueErasures
						? `${overview.overdueErasures} past the 30-day deadline.`
						: due
							? `Next due ${due.toLocaleDateString(undefined, { dateStyle: "medium" })}.`
							: "Nothing waiting."}
				</Figure>
				<Figure
					label="Refused sign-ins today"
					value={overview.refusedSignIns}
					tone={overview.refusedSignIns ? "warning" : "calm"}
					to="/audit"
				>
					Discord accounts that tried to sign in and aren't developers.
				</Figure>
				<Figure label="Paid servers" value={overview.paidServers} to="/servers">
					Servers on a plan above Swatch.
				</Figure>
				<Figure label="Configured servers" value={overview.configuredServers}>
					Servers with saved settings.
				</Figure>
				<Figure label="Panel actions today" value={overview.actionsToday} to="/audit">
					Every query and change in the last 24 hours.
				</Figure>
			</div>
		</>
	);
}

/**
 * One figure on the overview, linking to where it's dealt with.
 *
 * @param props The figure.
 * @returns The card.
 */
function Figure({
	label,
	value,
	tone = "calm",
	to,
	children
}: {
	readonly label: string;
	readonly value: number;
	readonly tone?: "calm" | "warning" | "danger";
	readonly to?: "/erasure" | "/audit" | "/servers";
	readonly children: ReactNode;
}): ReactNode {
	const body = (
		<Card className={cn("h-full transition-colors", to && "hover:bg-card-hover")}>
			<p className="text-[14px] font-bold tracking-[0.05em] text-subtle uppercase">
				{label}
			</p>
			<p
				className={cn(
					"mt-1 text-4xl font-bold tabular-nums",
					tone === "warning" && "text-warning",
					tone === "danger" && "text-destructive"
				)}
			>
				{value.toLocaleString()}
			</p>
			<p className="mt-1 text-[15px] text-muted-foreground">{children}</p>
		</Card>
	);

	return to ? (
		<Link to={to} className="rounded-[14px]">
			{body}
		</Link>
	) : (
		body
	);
}
