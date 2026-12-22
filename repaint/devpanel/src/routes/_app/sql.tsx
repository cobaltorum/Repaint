import { createFileRoute } from "@tanstack/react-router";
import { Check, Code2, LoaderCircle, Play, Square, TriangleAlert } from "lucide-react";
import {
	Suspense,
	lazy,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode
} from "react";

import { Notice, Segmented, UnlockChanges } from "@/components/Panel";
import { Builder, ConfigPathsContext, emptyQuery } from "@/components/query/Builder";
import { Results, type GridField, type Staged } from "@/components/query/Results";
import { ReviewEdits, type RowChange } from "@/components/query/Review";
import { SavedMenu, type SavedQuery } from "@/components/query/Saved";
import { Button } from "@/components/ui/Button";
import { checkQuery, compileQuery, readable, type BuilderQuery } from "@/lib/Query";
import { cn } from "@/lib/Utils";
import { getConfigPaths, runBuilderQuery, runQuery, type Cell } from "@/server/Tools";

const CodeEditor = lazy(() =>
	import("@/components/query/CodeEditor").then(module => ({ default: module.CodeEditor }))
);

export const Route = createFileRoute("/_app/sql")({
	// The config paths come from the schemas, which never change while the panel runs.
	loader: () => getConfigPaths(),
	staleTime: Infinity,
	component: SqlConsole
});

type Mode = "builder" | "editor";

/** What the results area shows. */
type Shown =
	| {
			readonly status: "rows";
			/** The table, when the rows came from the builder and can be edited. */
			readonly table: string | null;
			readonly fields: readonly GridField[];
			readonly rows: readonly (readonly Cell[])[];
			readonly elapsedMs: number;
			readonly summary: string;
			readonly isAtLimit: boolean;
	  }
	| { readonly status: "error"; readonly message: string }
	| { readonly status: "needs_code" };

/**
 * The SQL page: a query builder whose blocks come from the schema, and an editor for raw SQL.
 * Builder results can be edited a cell at a time; the changes apply together, after review.
 * Everything runs read-only until the session unlocks changes, and everything is audited.
 *
 * @returns The page.
 */
function SqlConsole(): ReactNode {
	const { signed } = Route.useRouteContext();
	const paths = Route.useLoaderData();
	const [mode, setMode] = useState<Mode>("builder");
	const [query, setQuery] = useState<BuilderQuery>(() => emptyQuery("MessageReport"));
	const [text, setText] = useState("");
	const [openCondition, setOpenCondition] = useState<number | null>(null);
	const [isSqlShown, setSqlShown] = useState(false);
	const [shown, setShown] = useState<Shown | null>(null);
	const [isRunning, setRunning] = useState(false);
	const [staged, setStaged] = useState<Staged>(new Map());
	const [isReviewing, setReviewing] = useState(false);
	const request = useRef(0);
	const prefilled = useRef("");
	const problems = useMemo(() => checkQuery(query, paths), [query, paths]);
	const compiled = useMemo(
		() => (problems.length ? null : readable(compileQuery(query, paths))),
		[query, paths, problems]
	);
	const canRun =
		!isRunning &&
		staged.size === 0 &&
		(mode === "builder" ? problems.length === 0 : text.trim().length > 0);

	// Takes the mode too, since a saved query can switch it and run in the same click.
	async function run(
		next: BuilderQuery = query,
		runMode: Mode = mode,
		isAfterApply = false
	): Promise<void> {
		if (isRunning || (staged.size && !isAfterApply)) return;

		const id = ++request.current;

		setRunning(true);

		try {
			const result: Shown =
				runMode === "builder"
					? await runBuilder(next, signed.csrfToken)
					: await runEditor(text, signed.csrfToken);

			if (id === request.current) setShown(result);
		} catch (error) {
			if (id === request.current)
				setShown({
					status: "error",
					message: error instanceof Error ? error.message : String(error)
				});
		} finally {
			if (id === request.current) setRunning(false);
		}
	}

	function switchMode(next: Mode): void {
		// The editor starts from the builder's query, until something else is typed in it.
		if (next === "editor" && compiled && (!text.trim() || text === prefilled.current)) {
			setText(compiled);
			prefilled.current = compiled;
		}

		setMode(next);
		setShown(null);
		setStaged(new Map());
	}

	function load(saved: SavedQuery): void {
		setStaged(new Map());
		setShown(null);

		if (saved.mode === "editor") {
			setMode("editor");
			setText(saved.sql);

			return;
		}

		setMode("builder");
		setQuery(saved.query);
		setOpenCondition(saved.needs ?? null);

		if (saved.needs === undefined && !checkQuery(saved.query, paths).length)
			void run(saved.query, "builder");
	}

	function onKeyDown(event: KeyboardEvent<HTMLElement>): void {
		if (event.defaultPrevented) return;

		if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			void run();
		}
	}

	const rows = shown?.status === "rows" ? shown : null;
	const sort = query.order[0];

	return (
		<ConfigPathsContext value={paths}>
			<header className="mb-4 flex flex-wrap items-baseline gap-x-4 gap-y-1">
				<h1 className="text-[30px] font-bold tracking-tight">SQL</h1>
				<p className="text-[15.5px] text-muted-foreground">
					Build a query from the schema, or write one. Every query is recorded in the
					audit log.
				</p>
			</header>
			<section
				aria-label="Query"
				onKeyDown={onKeyDown}
				className="flex h-[calc(100dvh-11.5rem)] min-h-[600px] flex-col overflow-hidden rounded-[14px] bg-card shadow-[0_0_0_1px_rgb(255_255_255/0.03)]"
			>
				<div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5 sm:px-4">
					<Segmented
						label="How to write the query"
						value={mode}
						options={[
							{ value: "builder", label: "Builder" },
							{ value: "editor", label: "Editor" }
						]}
						onChange={switchMode}
					/>
					<span aria-hidden className="mx-1 h-6 w-px bg-border" />
					{isRunning ? (
						<Button
							variant="secondary"
							className="h-9 text-[15px]"
							onClick={() => {
								request.current += 1;
								setRunning(false);
							}}
						>
							<Square className="fill-current" />
							Stop waiting
						</Button>
					) : (
						<Button
							className="h-9 text-[15px]"
							disabled={!canRun}
							onClick={() => void run()}
						>
							<Play className="fill-current" />
							Run
						</Button>
					)}
					<Button
						variant="ghost"
						className="h-9 text-[15px]"
						disabled={isRunning}
						onClick={() => {
							if (mode === "builder") setQuery(emptyQuery(query.table));
							else setText("");

							setShown(null);
							setStaged(new Map());
						}}
					>
						Clear
					</Button>
					<SavedMenu
						onLoad={load}
						current={
							mode === "builder"
								? problems.length
									? null
									: { mode: "builder", query }
								: text.trim()
									? { mode: "editor", sql: text }
									: null
						}
					/>
					{mode === "builder" ? (
						<Button
							variant={isSqlShown ? "secondary" : "ghost"}
							className="h-9 text-[15px]"
							aria-pressed={isSqlShown}
							onClick={() => setSqlShown(!isSqlShown)}
						>
							<Code2 />
							SQL
						</Button>
					) : null}
					<span
						className={cn(
							"ml-auto hidden items-center gap-1.5 text-[14px] font-semibold sm:flex",
							signed.canWrite ? "text-warning" : "text-subtle"
						)}
					>
						{signed.canWrite ? "Changes unlocked" : "Read only"}
					</span>
				</div>
				{mode === "builder" ? (
					<div className="max-h-[45%] shrink-0 overflow-y-auto border-b border-border">
						<Builder
							query={query}
							onChange={next => {
								setQuery(next);

								if (next.table !== query.table) setShown(null);
							}}
							openCondition={openCondition}
							onOpened={() => setOpenCondition(null)}
						/>
						{problems.length ? (
							<p className="flex items-center gap-2 px-5 pb-3 text-[14px] text-warning">
								<TriangleAlert className="size-4 shrink-0" />
								{problems[0]}
							</p>
						) : null}
						{isSqlShown && compiled ? (
							<pre className="mx-4 mb-4 max-h-40 animate-in overflow-auto rounded-[10px] bg-background px-4 py-3 font-mono text-[13.5px] leading-relaxed whitespace-pre-wrap text-muted-foreground duration-150 fade-in slide-in-from-top-1 sm:mx-5">
								{compiled}
							</pre>
						) : null}
					</div>
				) : (
					<div className="h-[38%] min-h-[160px] shrink-0 border-b border-border">
						<Suspense
							fallback={
								<div className="h-full animate-pulse bg-background/40" />
							}
						>
							<CodeEditor
								language="sql"
								label="SQL query"
								value={text}
								onChange={setText}
								onRun={() => void run()}
								placeholder='SELECT * FROM "TierGrant" ORDER BY created_at DESC LIMIT 20;'
								isAutoFocused
								className="h-full"
							/>
						</Suspense>
					</div>
				)}
				<div className="relative flex min-h-0 flex-1 flex-col">
					{rows ? (
						<Results
							key={`${rows.summary}-${rows.elapsedMs}`}
							fields={rows.fields}
							rows={rows.rows}
							table={rows.table}
							staged={staged}
							onStage={(row, column, value) => {
								const next = new Map(staged);
								const change = { ...next.get(row) };

								if (value === undefined) delete change[column];
								else change[column] = value;

								if (Object.keys(change).length) next.set(row, change);
								else next.delete(row);

								setStaged(next);
							}}
							sort={rows.table ? sort : undefined}
							onSort={
								rows.table
									? column => {
											const next: BuilderQuery = {
												...query,
												order: [
													{
														column,
														direction:
															sort?.column ===
																column &&
															sort.direction === "desc"
																? "asc"
																: "desc"
													}
												]
											};

											setQuery(next);
											void run(next);
										}
									: undefined
							}
						/>
					) : (
						<Empty
							shown={shown}
							csrfToken={signed.csrfToken}
							isRunning={isRunning}
						/>
					)}
					{staged.size && rows?.table ? (
						<EditBar
							staged={staged}
							onDiscard={() => setStaged(new Map())}
							onReview={() => setReviewing(true)}
						/>
					) : null}
				</div>
				<StatusBar shown={shown} isRunning={isRunning} hasChanges={staged.size > 0} />
			</section>
			{rows?.table ? (
				<ReviewEdits
					isOpen={isReviewing}
					onOpenChange={setReviewing}
					rows={changesOf(rows, staged)}
					table={rows.table}
					canWrite={signed.canWrite}
					csrfToken={signed.csrfToken}
					onApplied={() => {
						setStaged(new Map());
						setReviewing(false);
						void run(query, "builder", true);
					}}
				/>
			) : null}
		</ConfigPathsContext>
	);
}

/**
 * Runs a builder query and shapes what it returned.
 *
 * @param query The query.
 * @param csrfToken The session's token.
 * @returns What to show.
 */
async function runBuilder(query: BuilderQuery, csrfToken: string): Promise<Shown> {
	const result = await runBuilderQuery({ data: { query, csrfToken } });

	if (result.status === "error") return result;

	return {
		status: "rows",
		table: query.table,
		fields: result.fields,
		rows: result.rows,
		elapsedMs: result.elapsedMs,
		summary: `${result.rows.length.toLocaleString()} ${result.rows.length === 1 ? "row" : "rows"}`,
		isAtLimit: result.rows.length === query.limit
	};
}

/**
 * Runs raw SQL and shapes what it returned. Its rows can't be edited.
 *
 * @param sql The SQL.
 * @param csrfToken The session's token.
 * @returns What to show.
 */
async function runEditor(sql: string, csrfToken: string): Promise<Shown> {
	const result = await runQuery({ data: { query: sql, csrfToken } });

	if (result.status !== "done") return result;

	const seen = new Map<string, number>();
	const fields = result.columns.map((name): GridField => {
		const count = (seen.get(name) ?? 0) + 1;

		seen.set(name, count);

		return {
			label: count > 1 ? `${name} (${count})` : name,
			column: name,
			kind: "text",
			isList: false,
			isNullable: true,
			isKey: false,
			isEditable: false
		};
	});

	return {
		status: "rows",
		table: null,
		fields,
		rows: result.rows,
		elapsedMs: result.elapsedMs,
		summary: `${result.command || "Done"}: ${result.rowCount.toLocaleString()} ${result.rowCount === 1 ? "row" : "rows"}${result.isTruncated ? ", showing the first 500" : ""}`,
		isAtLimit: false
	};
}

/**
 * Turns the changes kept so far into one edit per row, matched on the row's whole key, with what
 * each changed column held before.
 *
 * @param shown The builder's rows.
 * @param staged The changes.
 * @returns The rows' changes.
 */
function changesOf(
	shown: Extract<Shown, { status: "rows" }>,
	staged: Staged
): readonly RowChange[] {
	const keys = shown.fields.flatMap((field, index) => (field.isKey ? [{ field, index }] : []));

	return [...staged].map(([row, set]) => ({
		edit: {
			table: shown.table ?? "",
			key: Object.fromEntries(
				keys.map(({ field, index }) => [field.column, shown.rows[row]?.[index]])
			),
			set
		},
		columns: Object.entries(set).flatMap(([column, after]) => {
			const index = shown.fields.findIndex(
				field => field.column === column && !field.path
			);
			const field = shown.fields[index];

			return field ? [{ field, before: shown.rows[row]?.[index] ?? null, after }] : [];
		})
	}));
}

/**
 * What the results area shows without rows: a start, an error, or a request to unlock changes.
 *
 * @param props What happened, the session's token, and whether a query is running.
 * @returns The message.
 */
function Empty({
	shown,
	csrfToken,
	isRunning
}: {
	readonly shown: Shown | null;
	readonly csrfToken: string;
	readonly isRunning: boolean;
}): ReactNode {
	if (shown?.status === "error")
		return (
			<div className="p-4 sm:p-5">
				<Notice>{shown.message}</Notice>
			</div>
		);

	if (shown?.status === "needs_code")
		return (
			<div className="grid gap-3 p-4 sm:p-5">
				<Notice tone="warning">
					That query writes, and this session hasn't unlocked changes. Unlock them,
					then run it again.
				</Notice>
				<UnlockChanges csrfToken={csrfToken} />
			</div>
		);

	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<p
				className={cn(
					"max-w-sm text-[15.5px] text-subtle",
					isRunning && "animate-pulse"
				)}
			>
				{isRunning
					? "Running…"
					: "Results show here. Run with Ctrl+Enter; in the results, arrow keys move between cells and Enter opens one."}
			</p>
		</div>
	);
}

/**
 * The bar that rises while changes wait to be applied.
 *
 * @param props The changes, and what discarding and reviewing do.
 * @returns The bar.
 */
function EditBar({
	staged,
	onDiscard,
	onReview
}: {
	readonly staged: Staged;
	readonly onDiscard: () => void;
	readonly onReview: () => void;
}): ReactNode {
	const changes = [...staged.values()].reduce(
		(sum, change) => sum + Object.keys(change).length,
		0
	);

	return (
		<div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
			<div
				role="status"
				className="pointer-events-auto flex animate-in items-center gap-3 rounded-[12px] bg-popover py-2 pr-2 pl-4 shadow-[0_0_0_1px_rgb(255_255_255/0.07),0_16px_40px_rgb(0_0_0/0.55)] duration-200 fade-in slide-in-from-bottom-3"
			>
				<span className="text-[15px] font-semibold">
					{changes} {changes === 1 ? "change" : "changes"} in {staged.size}{" "}
					{staged.size === 1 ? "row" : "rows"}
				</span>
				<Button variant="ghost" size="sm" className="h-9" onClick={onDiscard}>
					Discard
				</Button>
				<Button size="sm" className="h-9" onClick={onReview}>
					Review changes
				</Button>
			</div>
		</div>
	);
}

/**
 * The line along the bottom: how the last query went.
 *
 * @param props What happened, whether a query is running, and whether changes wait.
 * @returns The bar.
 */
function StatusBar({
	shown,
	isRunning,
	hasChanges
}: {
	readonly shown: Shown | null;
	readonly isRunning: boolean;
	readonly hasChanges: boolean;
}): ReactNode {
	return (
		<div className="flex h-10 shrink-0 items-center gap-4 border-t border-border bg-sidebar/60 px-4 text-[14px] text-muted-foreground tabular-nums">
			{isRunning ? (
				<span className="flex items-center gap-2">
					<LoaderCircle className="size-4 animate-spin text-lilac" />
					Running
				</span>
			) : shown?.status === "rows" ? (
				<>
					<span className="flex items-center gap-2">
						<Check className="size-4 text-success" />
						{shown.elapsedMs < 1000
							? `${shown.elapsedMs} ms`
							: `${(shown.elapsedMs / 1000).toFixed(2)} s`}
					</span>
					<span>{shown.summary}</span>
					{shown.isAtLimit ? (
						<span className="text-subtle">
							The limit was reached; there may be more.
						</span>
					) : null}
					{shown.table ? null : (
						<span className="text-subtle">Editor results can't be edited.</span>
					)}
				</>
			) : shown?.status === "error" ? (
				<span className="text-destructive">The query failed.</span>
			) : (
				<span className="text-subtle">Nothing run yet.</span>
			)}
			{hasChanges ? (
				<span className="ml-auto text-warning">
					Apply or discard changes before running again.
				</span>
			) : null}
		</div>
	);
}
