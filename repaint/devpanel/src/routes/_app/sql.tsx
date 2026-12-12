import { createFileRoute } from "@tanstack/react-router";
import { Play } from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";

import { Card, Notice, PageHeading, UnlockChanges } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import { runQuery, type QueryResult } from "@/server/Tools";

export const Route = createFileRoute("/_app/sql")({
	component: SqlConsole
});

/**
 * The SQL console. Queries run read-only until the session unlocks changes, and every query is
 * recorded in the audit log.
 *
 * @returns The page.
 */
function SqlConsole(): ReactNode {
	const { signed } = Route.useRouteContext();
	const [query, setQuery] = useState("");
	const [result, setResult] = useState<QueryResult | null>(null);
	const [isRunning, setRunning] = useState(false);

	async function run(): Promise<void> {
		if (!query.trim() || isRunning) return;

		setRunning(true);

		try {
			setResult(await runQuery({ data: { query, csrfToken: signed.csrfToken } }));
		} catch (error) {
			setResult({
				status: "error",
				message: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setRunning(false);
		}
	}

	function runOnShortcut(event: KeyboardEvent<HTMLTextAreaElement>): void {
		if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			void run();
		}
	}

	return (
		<>
			<PageHeading title="SQL">
				Runs against the production database with full access.{" "}
				{signed.canWrite
					? "Changes are unlocked, so writes apply immediately."
					: "Until you unlock changes, queries run read-only."}{" "}
				Every query is recorded in the audit log.
			</PageHeading>
			<Card className="grid gap-3">
				<label htmlFor="query" className="sr-only">
					Query
				</label>
				<textarea
					id="query"
					value={query}
					onChange={event => setQuery(event.target.value)}
					onKeyDown={runOnShortcut}
					spellCheck={false}
					autoCapitalize="off"
					autoCorrect="off"
					placeholder='SELECT * FROM "TierGrant" ORDER BY created_at DESC LIMIT 20;'
					className="min-h-[180px] w-full resize-y rounded-[10px] border border-input bg-background p-3 font-mono text-[15px] leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
				/>
				<div className="flex flex-wrap items-center gap-3">
					<Button onClick={() => void run()} disabled={!query.trim() || isRunning}>
						<Play />
						{isRunning ? "Running…" : "Run"}
					</Button>
					<span className="hidden text-[14px] text-subtle sm:inline">
						Ctrl+Enter runs it.
					</span>
				</div>
			</Card>
			<div className="mt-4">
				<Result result={result} csrfToken={signed.csrfToken} />
			</div>
		</>
	);
}

/**
 * What a query returned.
 *
 * @param props The result, and the session's token for unlocking changes.
 * @returns The result.
 */
function Result({
	result,
	csrfToken
}: {
	readonly result: QueryResult | null;
	readonly csrfToken: string;
}): ReactNode {
	if (!result) return null;

	if (result.status === "needs_code")
		return (
			<>
				<Notice tone="warning">
					That query writes, and this session hasn't unlocked changes. Unlock them,
					then run it again.
				</Notice>
				<div className="mt-3">
					<UnlockChanges csrfToken={csrfToken} />
				</div>
			</>
		);

	if (result.status === "error") return <Notice>{result.message}</Notice>;

	const summary = `${result.command || "Done"}: ${result.rowCount.toLocaleString()} ${result.rowCount === 1 ? "row" : "rows"} in ${result.elapsedMs} ms`;

	return (
		<Card className="grid gap-3 p-0 sm:p-0">
			<p className="px-4 pt-4 text-[14.5px] font-semibold text-subtle sm:px-5">
				{summary}
				{result.isTruncated ? ", showing the first 500" : ""}
			</p>
			{result.columns.length ? (
				<div className="max-h-[60vh] overflow-auto border-t border-border">
					<table className="w-full border-collapse font-mono text-[14px]">
						<thead className="sticky top-0 bg-popover">
							<tr>
								{result.columns.map((column, index) => (
									<th
										key={`${column}-${index}`}
										scope="col"
										className="px-3 py-2 text-left font-semibold whitespace-nowrap"
									>
										{column}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{result.rows.map((row, rowIndex) => (
								<tr
									key={rowIndex}
									className="border-t border-border even:bg-white/[0.015]"
								>
									{row.map((value, index) => (
										<td
											key={index}
											className={`max-w-[420px] truncate px-3 py-1.5 align-top ${value === "NULL" ? "text-subtle" : ""}`}
											title={value}
										>
											{value}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<p className="px-4 pb-4 text-[15px] text-muted-foreground sm:px-5">
					No rows to show.
				</p>
			)}
		</Card>
	);
}
