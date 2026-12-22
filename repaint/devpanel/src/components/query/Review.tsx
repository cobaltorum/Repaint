import { ArrowRight, ChevronDown, LoaderCircle } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Notice, UnlockChanges } from "@/components/Panel";
import { isSameValue, type GridField } from "@/components/query/Results";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { checkEdit, compileEdit, readable, type RowEdit } from "@/lib/Query";
import { cn } from "@/lib/Utils";
import { applyEdits, checkEdits, type Cell } from "@/server/Tools";

/** One row's changes, with what each column held before. */
export interface RowChange {
	readonly edit: RowEdit;
	readonly columns: readonly {
		readonly field: GridField;
		readonly before: Cell;
		readonly after: Cell;
	}[];
}

/** One value that differs, at a path inside a column, or the column itself. */
interface Difference {
	readonly path: string;
	/** Undefined when the path wasn't there. */
	readonly before: Cell | undefined;
	/** Undefined when the path is gone. */
	readonly after: Cell | undefined;
}

/**
 * Lists what differs between two values. Objects are compared key by key, so a config shows only
 * the settings that changed; anything else, lists included, counts as one value.
 *
 * @param before The old value.
 * @param after The new value.
 * @param path Where these are.
 * @param into Where to collect the differences.
 * @returns The differences.
 */
export function differences(
	before: Cell | undefined,
	after: Cell | undefined,
	path: readonly string[] = [],
	into: Difference[] = []
): Difference[] {
	if (isObject(before) && isObject(after)) {
		for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
			differences(before[key], after[key], [...path, key], into);

		return into;
	}

	if (!isSameValue(before, after)) into.push({ path: path.join("."), before, after });

	return into;
}

/**
 * Checks for a JSON object, not a list.
 *
 * @param value The value.
 * @returns Whether it's an object.
 */
function isObject(value: Cell | undefined): value is { readonly [key: string]: Cell } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Writes a value for one side of a change.
 *
 * @param value The value.
 * @param field Its column, for times.
 * @returns The text.
 */
function shown(value: Cell | undefined, field: GridField): string {
	if (value === undefined) return "not set";
	if (value === null) return "NULL";
	if (field.kind === "timestamp" && typeof value === "string")
		return value.replace("T", " ").replace(/(\.000)?Z$/, " UTC");
	if (typeof value === "string") return value;

	return JSON.stringify(value);
}

/**
 * Shows each changed row and what changes in it, then applies them all in one transaction.
 * Configs are checked against their schemas on the server as it opens.
 *
 * @param props Whether it's open, the rows, whether the session can write, its token, and what
 * applying does.
 * @returns The dialog.
 */
export function ReviewEdits({
	isOpen,
	onOpenChange,
	rows,
	table,
	canWrite,
	csrfToken,
	onApplied
}: {
	readonly isOpen: boolean;
	readonly onOpenChange: (isOpen: boolean) => void;
	readonly rows: readonly RowChange[];
	readonly table: string;
	readonly canWrite: boolean;
	readonly csrfToken: string;
	readonly onApplied: () => void;
}): ReactNode {
	const [isBusy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [serverProblems, setServerProblems] = useState<readonly string[] | null>(null);
	const [isSqlShown, setSqlShown] = useState(false);
	const edits = rows.map(row => row.edit);
	const localProblems = edits.flatMap(edit => checkEdit(edit));
	const problems = localProblems.length ? localProblems : (serverProblems ?? []);
	const changeCount = rows.reduce(
		(sum, row) =>
			sum +
			row.columns.reduce(
				(count, column) =>
					count + Math.max(differences(column.before, column.after).length, 1),
				0
			),
		0
	);
	const isChecking = serverProblems === null && !error;

	// Configs can only be checked against their schemas on the server, so that's asked on opening.
	useEffect(() => {
		if (!isOpen) return;

		let isCurrent = true;

		setServerProblems(null);
		setError(null);
		setSqlShown(false);
		checkEdits({ data: { edits: rows.map(row => row.edit), csrfToken } }).then(
			found => {
				if (isCurrent) setServerProblems(found);
			},
			(caught: unknown) => {
				if (isCurrent)
					setError(caught instanceof Error ? caught.message : String(caught));
			}
		);

		return () => {
			isCurrent = false;
		};
		// The rows can't change while the dialog is open, and they're a new array each render.
	}, [isOpen, csrfToken]);

	async function apply(): Promise<void> {
		setBusy(true);
		setError(null);

		try {
			const result = await applyEdits({ data: { edits, csrfToken } });

			if (result.status === "done") onApplied();
			else if (result.status === "error") setError(result.message);
			else setError("Unlock changes first.");
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog open={isOpen} onOpenChange={next => !isBusy && onOpenChange(next)}>
			<DialogContent
				showCloseButton={false}
				className="flex max-h-[min(760px,90dvh)] flex-col gap-0 overflow-hidden rounded-[14px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-3xl"
			>
				<DialogHeader className="gap-1.5 px-6 pt-6 pb-4">
					<DialogTitle className="text-2xl font-bold tracking-tight">
						Review {changeCount} {changeCount === 1 ? "change" : "changes"}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						In {rows.length} {rows.length === 1 ? "row" : "rows"} of {table}. They
						apply together, or not at all.
					</DialogDescription>
				</DialogHeader>
				<div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto px-6 pb-4">
					{problems.length ? <Notice>{problems.join(" ")}</Notice> : null}
					{error ? <Notice>{error}</Notice> : null}
					{rows.map(row => (
						<RowBlock key={JSON.stringify(row.edit.key)} row={row} />
					))}
					{isSqlShown ? (
						<pre className="max-h-[260px] animate-in overflow-auto rounded-[10px] bg-card px-4 py-3 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap text-muted-foreground duration-150 fade-in slide-in-from-top-1">
							{localProblems.length
								? ""
								: edits
										.map(edit => `${readable(compileEdit(edit))};`)
										.join("\n\n")}
						</pre>
					) : null}
					{canWrite ? null : <UnlockChanges csrfToken={csrfToken} />}
				</div>
				<div className="flex flex-wrap items-center gap-2 border-t border-border px-6 py-4">
					<Button
						variant="ghost"
						size="sm"
						aria-expanded={isSqlShown}
						onClick={() => setSqlShown(!isSqlShown)}
						className="text-muted-foreground"
					>
						<ChevronDown
							className={cn(
								"transition-transform duration-150",
								isSqlShown && "rotate-180"
							)}
						/>
						{isSqlShown ? "Hide SQL" : "Show SQL"}
					</Button>
					<span className="flex-1" />
					<DialogClose asChild>
						<Button variant="secondary" disabled={isBusy}>
							Keep editing
						</Button>
					</DialogClose>
					<Button
						disabled={isBusy || isChecking || !canWrite || problems.length > 0}
						onClick={() => void apply()}
					>
						{isBusy || isChecking ? (
							<LoaderCircle className="animate-spin" />
						) : null}
						{isBusy ? "Applying…" : isChecking ? "Checking…" : "Apply changes"}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * One changed row: which row, by its key, then a line per value that changes.
 *
 * @param props The row.
 * @returns The block.
 */
function RowBlock({ row }: { readonly row: RowChange }): ReactNode {
	return (
		<section className="overflow-hidden rounded-[12px] bg-card">
			<header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border px-4 py-2.5">
				{Object.entries(row.edit.key).map(([column, value]) => (
					<span key={column} className="text-[14px]">
						<span className="text-subtle">{column}</span>{" "}
						<span className="font-mono font-semibold tabular-nums">
							{String(value)}
						</span>
					</span>
				))}
			</header>
			<div className="divide-y divide-border/70">
				{row.columns.map(column => {
					const found = differences(column.before, column.after);

					return (
						<div key={column.field.column} className="grid gap-1 px-4 py-3">
							<span className="text-[14.5px] font-semibold">
								{column.field.column}
							</span>
							{found.length ? (
								<ul className="grid gap-1.5">
									{found.map(difference => (
										<ChangeLine
											key={difference.path}
											difference={difference}
											field={column.field}
										/>
									))}
								</ul>
							) : (
								<p className="text-[14px] text-subtle">
									Only formatting changes.
								</p>
							)}
						</div>
					);
				})}
			</div>
		</section>
	);
}

/**
 * One value that changes: where it is, what it was, and what it becomes.
 *
 * @param props The difference, and its column.
 * @returns The line.
 */
function ChangeLine({
	difference,
	field
}: {
	readonly difference: Difference;
	readonly field: GridField;
}): ReactNode {
	const before = shown(difference.before, field);
	const after = shown(difference.after, field);

	return (
		<li className="grid items-start gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,13rem)_1fr]">
			{difference.path ? (
				<span
					className="truncate pt-0.5 font-mono text-[13.5px] text-mist"
					title={difference.path}
				>
					{difference.path}
				</span>
			) : (
				<span className="hidden sm:block" />
			)}
			<span className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[13.5px]">
				<span
					title={before}
					className={cn(
						"max-w-full truncate rounded-[6px] px-1.5 py-0.5",
						difference.before === undefined
							? "text-subtle italic"
							: "bg-destructive/10 text-destructive/85 line-through decoration-destructive/50"
					)}
				>
					{before}
				</span>
				<ArrowRight aria-label="becomes" className="size-3.5 shrink-0 text-subtle" />
				<span
					title={after}
					className={cn(
						"max-w-full truncate rounded-[6px] px-1.5 py-0.5",
						difference.after === undefined
							? "text-subtle italic"
							: "bg-success/10 text-success"
					)}
				>
					{difference.after === undefined ? "removed" : after}
				</span>
			</span>
		</li>
	);
}
