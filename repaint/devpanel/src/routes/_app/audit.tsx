import { createFileRoute } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";

import { Card, PageHeading } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/Utils";
import { listAudit, type AuditRow } from "@/server/Tools";

/** The filters, by the start of an action's name. */
const FILTERS = [
	{ label: "Everything", action: null },
	{ label: "Sign-ins", action: "sign_in" },
	{ label: "Wrong codes", action: "code" },
	{ label: "SQL", action: "sql" },
	{ label: "Plans", action: "tier" },
	{ label: "Erasure", action: "erasure" }
] as const;

export const Route = createFileRoute("/_app/audit")({
	validateSearch: (search: Record<string, unknown>): { action?: string } => ({
		action: FILTERS.some(filter => filter.action === search.action)
			? (search.action as string)
			: undefined
	}),
	loaderDeps: ({ search }) => ({ action: search.action ?? null }),
	loader: ({ deps }) => listAudit({ data: { before: null, action: deps.action } }),
	component: Audit
});

/**
 * The audit log: everything done in the panel, newest first.
 *
 * @returns The page.
 */
function Audit(): ReactNode {
	const first = Route.useLoaderData();
	const { action } = Route.useSearch();
	const navigate = Route.useNavigate();
	const [older, setOlder] = useState<AuditRow[]>([]);
	const [isLoading, setLoading] = useState(false);
	const rows = [...first, ...older];

	async function loadMore(): Promise<void> {
		const last = rows.at(-1);
		if (!last) return;

		setLoading(true);
		const page = await listAudit({
			data: { before: last.createdAt, action: action ?? null }
		});
		setOlder(current => [...current, ...page]);
		setLoading(false);
	}

	return (
		<>
			<PageHeading title="Audit log">
				Every sign-in, wrong code, query and change made in the panel. It's also written
				to the panel's logs, which no query can reach.
			</PageHeading>
			<div className="mb-4 flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]">
				{FILTERS.map(filter => (
					<button
						key={filter.label}
						type="button"
						onClick={() => {
							setOlder([]);
							void navigate({
								search: filter.action ? { action: filter.action } : {}
							});
						}}
						className={cn(
							"h-10 shrink-0 rounded-lg px-3.5 text-[15px] font-semibold transition-colors",
							(action ?? null) === filter.action
								? "bg-sidebar-accent text-white"
								: "text-muted-foreground hover:bg-card hover:text-foreground"
						)}
					>
						{filter.label}
					</button>
				))}
			</div>
			{rows.length ? (
				<ul className="grid gap-2">
					{rows.map(row => (
						<li key={row.id}>
							<Card className="py-3 sm:py-3.5">
								<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
									<span className="font-semibold">{row.actor}</span>
									<code className="rounded-md bg-secondary px-1.5 py-0.5 text-[13px]">
										{row.action}
									</code>
									<time
										dateTime={row.createdAt}
										className="ml-auto text-[14px] text-subtle tabular-nums"
									>
										{new Date(row.createdAt).toLocaleString(
											undefined,
											{
												dateStyle: "medium",
												timeStyle: "medium"
											}
										)}
									</time>
								</div>
								<pre className="mt-2 max-h-48 overflow-auto font-mono text-[13.5px] whitespace-pre-wrap break-words text-muted-foreground">
									{row.detail}
								</pre>
								{row.ip ? (
									<p className="mt-1 text-[13px] text-subtle">
										From {row.ip}
									</p>
								) : null}
							</Card>
						</li>
					))}
				</ul>
			) : (
				<Card>
					<p className="text-muted-foreground">Nothing recorded yet.</p>
				</Card>
			)}
			{rows.length >= 100 && rows.length % 100 === 0 ? (
				<div className="mt-4 flex justify-center">
					<Button
						variant="secondary"
						disabled={isLoading}
						onClick={() => void loadMore()}
					>
						{isLoading ? "Loading…" : "Show older"}
					</Button>
				</div>
			) : null}
		</>
	);
}
