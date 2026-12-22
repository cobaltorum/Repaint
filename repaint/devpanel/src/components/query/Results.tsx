import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, Copy, KeyRound, Undo2 } from "lucide-react";
import {
	Suspense,
	lazy,
	useEffect,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode
} from "react";

import { Segmented } from "@/components/Panel";
import { parseTime, KIND_LABELS } from "@/components/query/Builder";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/Popover";
import { checkValue, valueSchema, type FieldInfo, type FieldKind } from "@/lib/Query";
import { cn } from "@/lib/Utils";
import type { Cell } from "@/server/Tools";

const CodeEditor = lazy(() =>
	import("@/components/query/CodeEditor").then(module => ({ default: module.CodeEditor }))
);

/** A column of the results. */
export interface GridField extends FieldInfo {
	readonly label: string;
	readonly column: string;
	readonly path?: readonly string[];
	readonly isKey: boolean;
	readonly isEditable: boolean;
}

/** Changes not yet applied, by row, then column. */
export type Staged = ReadonlyMap<number, Readonly<Record<string, Cell>>>;

const ROW_HEIGHT = 36;

const WIDTHS: Record<FieldKind, number> = {
	text: 240,
	int: 110,
	bigint: 210,
	float: 120,
	bool: 100,
	timestamp: 200,
	enum: 170,
	json: 320,
	bytes: 160
};

/**
 * Works out a column's width from what it holds and its name.
 *
 * @param field The column.
 * @returns The width, in pixels.
 */
function widthOf(field: GridField): number {
	return Math.min(Math.max(WIDTHS[field.kind], field.label.length * 8.5 + 48), 440);
}

/**
 * Writes a value for a cell.
 *
 * @param value The value.
 * @param field Its column.
 * @returns The text.
 */
export function show(value: Cell | undefined, field: GridField): string {
	if (value === null || value === undefined) return "NULL";
	if (field.kind === "timestamp" && typeof value === "string")
		return value.replace("T", " ").replace(/(\.\d+)?Z$/, "");
	if (typeof value === "object") return JSON.stringify(value);

	return String(value);
}

/**
 * Compares two values, JSON included.
 *
 * @param a One value.
 * @param b The other.
 * @returns Whether they're the same.
 */
export function isSameValue(a: Cell | undefined, b: Cell | undefined): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The results grid. Only rows in view are drawn, so long results stay smooth. Arrow keys move
 * between cells, Enter opens one, and Ctrl+C copies it. When a table is given, editable cells open
 * an editor and their changes are kept until they're applied.
 *
 * @param props The columns and rows, the table they came from when they can be edited, the
 * changes kept so far, and what keeping, sorting and the current sort are.
 * @returns The grid.
 */
export function Results({
	fields,
	rows,
	table,
	staged,
	onStage,
	sort,
	onSort
}: {
	readonly fields: readonly GridField[];
	readonly rows: readonly (readonly Cell[])[];
	/** The table, when the rows can be edited. */
	readonly table: string | null;
	readonly staged: Staged;
	readonly onStage: (row: number, column: string, value: Cell | undefined) => void;
	readonly sort?: { readonly column: string; readonly direction: "asc" | "desc" };
	readonly onSort?: (column: string) => void;
}): ReactNode {
	const scroller = useRef<HTMLDivElement>(null);
	const [active, setActive] = useState<{ row: number; col: number } | null>(null);
	const [opened, setOpened] = useState<{ row: number; col: number } | null>(null);
	const widths = fields.map(widthOf);
	const template = `${widths.map(width => `${width}px`).join(" ")} minmax(24px, 1fr)`;
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scroller.current,
		estimateSize: () => ROW_HEIGHT,
		overscan: 12
	});

	useEffect(() => {
		setActive(null);
		setOpened(null);
	}, [rows]);

	useEffect(() => {
		if (!active) return;

		virtualizer.scrollToIndex(active.row, { align: "auto" });
		document
			.getElementById(cellId(active.row, active.col))
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [active, virtualizer]);

	const valueAt = (row: number, col: number): Cell | undefined => {
		const field = fields[col];
		const change = field && staged.get(row);

		return change && field && Object.hasOwn(change, field.column)
			? change[field.column]
			: rows[row]?.[col];
	};

	function move(event: KeyboardEvent<HTMLDivElement>): void {
		if (opened) return;

		const current = active ?? { row: 0, col: 0 };
		const steps: Record<string, [number, number]> = {
			ArrowUp: [-1, 0],
			ArrowDown: [1, 0],
			ArrowLeft: [0, -1],
			ArrowRight: [0, 1],
			PageUp: [-15, 0],
			PageDown: [15, 0]
		};
		const step = steps[event.key];

		if (step) {
			event.preventDefault();
			setActive({
				row: Math.min(Math.max(current.row + step[0], 0), rows.length - 1),
				col: Math.min(Math.max(current.col + step[1], 0), fields.length - 1)
			});

			return;
		}

		if (event.key === "Enter" && active) {
			event.preventDefault();
			setOpened(active);
		} else if (event.key === "Escape") setActive(null);
		else if (event.key.toLowerCase() === "c" && (event.ctrlKey || event.metaKey) && active) {
			const field = fields[active.col];

			if (field)
				void navigator.clipboard.writeText(
					show(valueAt(active.row, active.col), field)
				);
		}
	}

	if (!fields.length) return null;

	return (
		<div
			ref={scroller}
			role="grid"
			tabIndex={0}
			aria-label="Results"
			aria-rowcount={rows.length + 1}
			aria-colcount={fields.length}
			aria-activedescendant={active ? cellId(active.row, active.col) : undefined}
			onKeyDown={move}
			className="relative min-h-0 flex-1 overflow-auto outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--ring)]"
		>
			<div
				role="row"
				aria-rowindex={1}
				className="sticky top-0 z-10 grid min-w-max border-b border-border bg-popover"
				style={{ gridTemplateColumns: template }}
			>
				{fields.map(field => {
					const isSorted = sort?.column === field.column && !field.path;
					const isSortable = Boolean(onSort) && !field.path;

					return (
						<div
							key={field.label}
							role="columnheader"
							aria-sort={
								isSorted
									? sort?.direction === "asc"
										? "ascending"
										: "descending"
									: undefined
							}
							className="flex h-10 min-w-0 items-center"
						>
							<button
								type="button"
								disabled={!isSortable}
								onClick={() => onSort?.(field.column)}
								title={
									field.doc ??
									`${field.label}, ${KIND_LABELS[field.kind]}`
								}
								className="flex h-full w-full min-w-0 items-center gap-1.5 px-3 text-left text-[14px] font-semibold text-muted-foreground transition-colors enabled:hover:text-foreground"
							>
								{field.isKey ? (
									<KeyRound
										aria-label="Key"
										className="size-3.5 shrink-0 text-lilac"
									/>
								) : null}
								<span className="truncate">{field.label}</span>
								{isSorted ? (
									sort?.direction === "asc" ? (
										<ArrowUp className="size-3.5 shrink-0 text-lilac" />
									) : (
										<ArrowDown className="size-3.5 shrink-0 text-lilac" />
									)
								) : null}
							</button>
						</div>
					);
				})}
				<div aria-hidden />
			</div>
			<div className="relative min-w-max" style={{ height: virtualizer.getTotalSize() }}>
				{virtualizer.getVirtualItems().map(item => {
					const row = item.index;
					const change = staged.get(row);

					return (
						<div
							key={item.key}
							role="row"
							aria-rowindex={row + 2}
							className={cn(
								"absolute inset-x-0 top-0 grid border-b border-border/70",
								row % 2 ? "bg-white/[0.012]" : "",
								change ? "bg-lilac/[0.05]" : ""
							)}
							style={{
								gridTemplateColumns: template,
								height: ROW_HEIGHT,
								transform: `translateY(${item.start}px)`
							}}
						>
							{fields.map((field, col) => {
								const value = valueAt(row, col);
								const isChanged = Boolean(
									change && Object.hasOwn(change, field.column)
								);
								const isActive = active?.row === row && active.col === col;
								const isOpen = opened?.row === row && opened.col === col;
								const cell = (
									<div
										id={cellId(row, col)}
										role="gridcell"
										aria-selected={isActive}
										onClick={() => {
											setActive({ row, col });
											setOpened({ row, col });
										}}
										className={cn(
											"relative flex min-w-0 cursor-default items-center px-3 text-[14px]",
											["int", "bigint", "float"].includes(
												field.kind
											) && !field.path
												? "justify-end font-mono tabular-nums"
												: "font-mono",
											isActive
												? "shadow-[inset_0_0_0_1.5px_var(--lilac)]"
												: "hover:bg-white/[0.03]",
											isChanged
												? "bg-warning/[0.09] text-warning"
												: ""
										)}
									>
										{isChanged ? (
											<span
												aria-label="Changed"
												className="absolute top-1 left-1 size-1.5 rounded-full bg-warning"
											/>
										) : null}
										<CellText value={value} field={field} />
									</div>
								);

								if (!isOpen)
									return (
										<div key={field.label} className="contents">
											{cell}
										</div>
									);

								return (
									<Popover
										key={field.label}
										open
										onOpenChange={next => {
											if (!next) {
												setOpened(null);
												scroller.current?.focus();
											}
										}}
									>
										<PopoverAnchor asChild>{cell}</PopoverAnchor>
										<PopoverContent
											align="start"
											sideOffset={6}
											className={cn(
												"p-0",
												field.kind === "json" || field.isList
													? "w-[min(640px,92vw)]"
													: "w-[360px]"
											)}
										>
											{table && field.isEditable ? (
												<CellEditor
													table={table}
													field={field}
													original={rows[row]?.[col] ?? null}
													value={value ?? null}
													isChanged={isChanged}
													onKeep={next => {
														onStage(
															row,
															field.column,
															isSameValue(
																next,
																rows[row]?.[col]
															)
																? undefined
																: next
														);
														setOpened(null);
														scroller.current?.focus();
													}}
													onUndo={() => {
														onStage(
															row,
															field.column,
															undefined
														);
														setOpened(null);
														scroller.current?.focus();
													}}
												/>
											) : (
												<CellViewer
													value={value ?? null}
													field={field}
												/>
											)}
										</PopoverContent>
									</Popover>
								);
							})}
							<div aria-hidden />
						</div>
					);
				})}
			</div>
		</div>
	);
}

/**
 * Names a cell, for the grid's active cell.
 *
 * @param row The row.
 * @param col The column.
 * @returns The ID.
 */
function cellId(row: number, col: number): string {
	return `cell-${row}-${col}`;
}

/**
 * A cell's text, styled by what it holds.
 *
 * @param props The value and its column.
 * @returns The text.
 */
function CellText({
	value,
	field
}: {
	readonly value: Cell | undefined;
	readonly field: GridField;
}): ReactNode {
	if (value === null || value === undefined)
		return <span className="text-subtle/70 italic">NULL</span>;
	if (typeof value === "boolean")
		return <span className={value ? "text-success" : "text-subtle"}>{String(value)}</span>;

	return (
		<span className={cn("truncate", field.kind === "enum" ? "text-mist" : "")}>
			{show(value, field)}
		</span>
	);
}

/**
 * Shows a whole value that can't be edited here, with a copy button.
 *
 * @param props The value and its column.
 * @returns The viewer.
 */
function CellViewer({
	value,
	field
}: {
	readonly value: Cell;
	readonly field: GridField;
}): ReactNode {
	const text = prettyText(value, field);

	return (
		<div className="grid gap-2 p-3">
			<div className="flex items-center gap-2 text-[14px] font-semibold text-muted-foreground">
				<span className="truncate">{field.label}</span>
				<Button
					variant="ghost"
					size="sm"
					className="ml-auto"
					onClick={() => void navigator.clipboard.writeText(text)}
				>
					<Copy />
					Copy
				</Button>
			</div>
			<pre className="max-h-[50vh] overflow-auto rounded-[8px] bg-background p-3 font-mono text-[13.5px] leading-relaxed whitespace-pre-wrap break-all">
				{text}
			</pre>
		</div>
	);
}

/**
 * Writes a value in full: JSON indented, and JSON in text, from the editor, too.
 *
 * @param value The value.
 * @param field Its column.
 * @returns The text.
 */
function prettyText(value: Cell, field: GridField): string {
	if (value !== null && typeof value === "object") return JSON.stringify(value, null, 2);

	if (typeof value === "string" && /^[[{]/.test(value)) {
		try {
			return JSON.stringify(JSON.parse(value), null, 2);
		} catch {
			return value;
		}
	}

	return show(value, field);
}

/**
 * Edits one cell, with an input that fits what it holds. JSON in a config column must still
 * follow the config's schema.
 *
 * @param props The table and column, the value as loaded and as it is now, and what keeping and
 * undoing do.
 * @returns The editor.
 */
function CellEditor({
	table,
	field,
	original,
	value,
	isChanged,
	onKeep,
	onUndo
}: {
	readonly table: string;
	readonly field: GridField;
	readonly original: Cell;
	readonly value: Cell;
	readonly isChanged: boolean;
	readonly onKeep: (value: Cell) => void;
	readonly onUndo: () => void;
}): ReactNode {
	const isJson = field.kind === "json" || field.isList;
	const [text, setText] = useState(() =>
		isJson
			? JSON.stringify(value, null, 2)
			: value === null
				? ""
				: field.kind === "timestamp" && typeof value === "string"
					? value.replace("T", " ").replace(/Z$/, "")
					: show(value, field)
	);
	const [isNull, setNull] = useState(value === null);
	const parsed = isNull ? { value: null as Cell } : readDraft(text, field);
	const problem =
		"problem" in parsed
			? parsed.problem
			: checkValue(table, field.column, field, parsed.value);
	const keep = (): void => {
		if (!problem && "value" in parsed) onKeep(parsed.value);
	};

	return (
		<form
			className="grid gap-3 p-3"
			onSubmit={event => {
				event.preventDefault();
				keep();
			}}
			onKeyDown={event => {
				if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
					event.preventDefault();
					keep();
				}
			}}
		>
			<div className="flex items-baseline gap-2">
				<span className="truncate text-[15px] font-semibold">{field.label}</span>
				<span className="text-[13px] text-subtle">
					{field.isList ? "list of " : ""}
					{KIND_LABELS[field.kind]}
				</span>
			</div>
			{isNull ? (
				<p className="rounded-[8px] bg-background px-3 py-2.5 text-[14.5px] text-subtle italic">
					Empty (NULL)
				</p>
			) : isJson ? (
				<Suspense
					fallback={
						<div className="h-[300px] animate-pulse rounded-[8px] bg-background" />
					}
				>
					<CodeEditor
						language="json"
						label={`${field.label}, as JSON`}
						value={text}
						onChange={setText}
						onRun={keep}
						isAutoFocused
						className="h-[300px] rounded-[8px] bg-background"
					/>
				</Suspense>
			) : field.kind === "bool" ? (
				<Segmented
					label={field.label}
					value={text === "true" ? "true" : "false"}
					options={[
						{ value: "true", label: "true" },
						{ value: "false", label: "false" }
					]}
					onChange={setText}
				/>
			) : field.kind === "enum" ? (
				<div className="flex max-h-[240px] flex-wrap gap-1.5 overflow-y-auto">
					{(field.values ?? []).map(option => (
						<button
							key={option}
							type="button"
							aria-pressed={text === option}
							onClick={() => setText(option)}
							className={cn(
								"h-8 rounded-[8px] px-3 text-[14.5px] font-medium transition-colors",
								text === option
									? "bg-primary text-white"
									: "bg-secondary text-muted-foreground hover:bg-control-hover hover:text-foreground"
							)}
						>
							{option}
						</button>
					))}
				</div>
			) : field.kind === "text" ? (
				<textarea
					aria-label={field.label}
					autoFocus
					value={text}
					onChange={event => setText(event.target.value)}
					rows={Math.min(Math.max(text.split("\n").length, 2), 10)}
					className="w-full resize-y rounded-[8px] border border-input bg-background p-2.5 font-mono text-[14px] leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
				/>
			) : (
				<Input
					aria-label={field.label}
					autoFocus
					value={text}
					inputMode={field.kind === "timestamp" ? undefined : "decimal"}
					placeholder={
						field.kind === "timestamp" ? "2026-12-20 14:00, in UTC" : undefined
					}
					onChange={event => setText(event.target.value)}
					className="h-10 font-mono text-[14.5px] md:text-[14.5px]"
				/>
			)}
			{problem ? (
				<p role="alert" className="text-[14px] text-destructive">
					{problem}
				</p>
			) : null}
			{!isSameValue(
				original,
				isNull ? null : "value" in parsed ? parsed.value : undefined
			) ? (
				<p className="truncate text-[13.5px] text-subtle">
					Was {show(original, field)}
				</p>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				{field.isNullable ? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={() => setNull(!isNull)}
					>
						{isNull ? "Set a value" : "Set to empty"}
					</Button>
				) : null}
				{isChanged ? (
					<Button type="button" variant="ghost" size="sm" onClick={onUndo}>
						<Undo2 />
						Undo change
					</Button>
				) : null}
				<Button type="submit" size="sm" className="ml-auto" disabled={Boolean(problem)}>
					Keep change
				</Button>
			</div>
		</form>
	);
}

/**
 * Reads what was typed into a cell's editor as the column's kind of value.
 *
 * @param text What was typed.
 * @param field The column.
 * @returns The value, or why it can't be read.
 */
function readDraft(text: string, field: GridField): { value: Cell } | { problem: string } {
	if (field.kind === "json" || field.isList) {
		try {
			return { value: JSON.parse(text) as Cell };
		} catch {
			return { problem: "That isn't valid JSON." };
		}
	}

	if (field.kind === "bool") return { value: text === "true" };
	if (field.kind === "int" || field.kind === "float") {
		const number = Number(text);

		return text.trim() && Number.isFinite(number)
			? { value: number }
			: { problem: "That isn't a number." };
	}

	if (field.kind === "timestamp") {
		const time = parseTime(text);

		return time ? { value: time } : { problem: "That isn't a time Repaint can read." };
	}

	if (!valueSchema(field).safeParse(text).success)
		return { problem: "That isn't a valid value." };

	return { value: text };
}
