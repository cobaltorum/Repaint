import { Link, createFileRoute } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { Card, PageHeading } from "@/components/Panel";
import { cn } from "@/lib/Utils";
import { listErasures, type ErasureSummary } from "@/server/Tools";

export const Route = createFileRoute("/_app/erasure/")({
	loader: () => listErasures(),
	component: Erasures
});

/**
 * The erasure requests people sent from paint.blue, waiting ones first.
 *
 * @returns The page.
 */
function Erasures(): ReactNode {
	const requests = Route.useLoaderData();

	return (
		<>
			<PageHeading title="Erasure requests">
				People who asked for their data to be erased, after signing in with Discord to
				prove the account is theirs. The law gives a month to answer.
			</PageHeading>
			{requests.length ? (
				<ul className="grid gap-2">
					{requests.map(request => (
						<RequestRow key={request.id} request={request} />
					))}
				</ul>
			) : (
				<Card>
					<p className="text-muted-foreground">No requests yet.</p>
				</Card>
			)}
		</>
	);
}

/**
 * One request in the list, with how long is left on a waiting one.
 *
 * @param props The request.
 * @returns The row.
 */
function RequestRow({ request }: { readonly request: ErasureSummary }): ReactNode {
	const daysLeft = Math.ceil((new Date(request.dueAt).getTime() - Date.now()) / 86_400_000);
	const isPending = request.status === "Pending";

	return (
		<li>
			<Link
				to="/erasure/$id"
				params={{ id: String(request.id) }}
				className="flex items-center gap-4 rounded-[10px] bg-card px-4 py-3.5 transition-colors hover:bg-card-hover"
			>
				<div className="min-w-0 flex-1">
					<p className="truncate font-semibold">{request.username}</p>
					<p className="truncate text-[14px] text-muted-foreground">
						{request.userId}, sent{" "}
						{new Date(request.createdAt).toLocaleDateString(undefined, {
							dateStyle: "medium"
						})}
					</p>
				</div>
				<span
					className={cn(
						"shrink-0 rounded-full px-2.5 py-1 text-[13.5px] font-semibold",
						!isPending && "bg-secondary text-subtle",
						isPending && daysLeft < 0 && "bg-destructive/15 text-destructive",
						isPending &&
							daysLeft >= 0 &&
							daysLeft <= 7 &&
							"bg-warning/15 text-warning",
						isPending && daysLeft > 7 && "bg-primary/15 text-lilac"
					)}
				>
					{isPending
						? daysLeft < 0
							? `${-daysLeft} days overdue`
							: `${daysLeft} days left`
						: request.status}
				</span>
				<ChevronRight className="size-5 shrink-0 text-subtle" />
			</Link>
		</li>
	);
}
