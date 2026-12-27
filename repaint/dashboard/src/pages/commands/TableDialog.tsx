import { Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { undoKeys, useHistory } from "@/lib/History";
import { useRowKeys } from "@/lib/Rows";
import { LeavingRow } from "./CustomCommands";
import { cn } from "@/lib/Utils";

/**
 * A table of keys and values that custom commands look up.
 */
export interface Table {
	name: string;
	description: string;
	entries: { key: string; value: string }[];
}

/**
 * The names tables can have: a letter, then lowercase letters, numbers, and underscores.
 */
const TABLE_NAME = /^[a-z][a-z0-9_]{0,31}$/;

const fieldClass =
	"w-full rounded-sm bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Edits one table on its own copy; nothing reaches the draft until Save. Blank rows are dropped on
 * save, and keys match whatever their capitals.
 */
export function TableDialog({
	open,
	editing,
	takenNames,
	entryLimit,
	onOpenChange,
	onSave
}: {
	readonly open: boolean;
	/** The table being edited and where it sits, -1 for a new one. Kept while the dialog closes. */
	readonly editing: { readonly index: number; readonly table: Table } | null;
	readonly takenNames: ReadonlySet<string>;
	readonly entryLimit: number;
	readonly onOpenChange: (open: boolean) => void;
	readonly onSave: (table: Table) => void;
}) {
	const history = useHistory<Table>({ name: "", description: "", entries: [] });
	const table = history.value;
	const [error, setError] = useState("");
	const isNew = editing?.index === -1;

	useEffect(() => {
		if (!open || !editing) return;

		history.reset(structuredClone(editing.table));
		setError("");
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, editing]);

	const change = (next: Partial<Table>) => {
		setError("");
		history.set(current => ({ ...current, ...next }));
	};

	const rows = useRowKeys(table.entries.length);
	const [leaving, setLeaving] = useState<ReadonlySet<number>>(new Set());

	const setEntry = (index: number, field: "key" | "value", value: string) =>
		change({
			entries: table.entries.map((entry, position) =>
				position === index ? { ...entry, [field]: value } : entry
			)
		});

	const save = () => {
		const kept = table.entries.filter(entry => entry.key.trim() || entry.value.trim());
		const keys = new Set<string>();
		let problem = "";

		if (!TABLE_NAME.test(table.name))
			problem =
				"Start the name with a letter, then use lowercase letters, numbers, and underscores.";
		else if (takenNames.has(table.name))
			problem = `Another table is already named ${table.name}.`;

		for (const entry of kept) {
			const key = entry.key.trim().toLowerCase();

			if (problem) break;
			if (!key) problem = "Give every entry a key.";
			else if (!entry.value.trim()) problem = `Give ${entry.key.trim()} a value.`;
			else if (keys.has(key)) problem = `${entry.key.trim()} is listed twice.`;

			keys.add(key);
		}

		if (problem) return setError(problem);

		onSave({
			name: table.name,
			description: table.description.trim(),
			entries: kept.map(entry => ({ key: entry.key.trim(), value: entry.value }))
		});
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-[calc(100dvh-min(4rem,8dvh))] grid-rows-[auto_minmax(0,1fr)_auto] rounded-lg border-0 bg-card sm:max-w-2xl"
				onKeyDown={undoKeys(history)}
			>
				<DialogHeader>
					<DialogTitle className="text-2xl">
						{isNew ? "New table" : "Edit table"}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						Keys match whatever their capitals.
					</DialogDescription>
				</DialogHeader>

				<div className="-mx-6 grid grid-cols-[minmax(0,1fr)] content-start gap-5 overflow-y-auto px-6 py-1">
					<div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3 max-sm:grid-cols-1">
						<label className="grid gap-1.5">
							<span className="font-semibold">Name</span>
							<input
								className={cn(fieldClass, "h-10")}
								maxLength={32}
								spellCheck={false}
								value={table.name}
								onChange={event =>
									change({ name: event.target.value.toLowerCase() })
								}
							/>
						</label>
						<label className="grid gap-1.5">
							<span className="font-semibold">Description</span>
							<input
								className={cn(fieldClass, "h-10")}
								maxLength={100}
								placeholder="What it holds"
								value={table.description}
								onChange={event =>
									change({ description: event.target.value })
								}
							/>
						</label>
					</div>

					<div className="flex flex-col gap-2">
						<div className="flex items-baseline justify-between">
							<span className="font-semibold">Entries</span>
							<span className="text-sm text-muted-foreground">
								{table.entries.length} of {entryLimit}
							</span>
						</div>
						{table.entries.map((entry, index) => {
							const key = rows.keys[index]!;

							return (
								<LeavingRow
									key={key}
									isNew={rows.isNew(key)}
									isLeaving={leaving.has(key)}
									onGone={() => {
										setLeaving(
											current =>
												new Set(
													[...current].filter(
														entry => entry !== key
													)
												)
										);
										rows.remove(index);
										change({
											entries: table.entries.filter(
												(_, position) => position !== index
											)
										});
									}}
								>
									<div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-start gap-2">
										<input
											aria-label={`Entry ${index + 1} key`}
											placeholder="Key"
											maxLength={100}
											className={cn(fieldClass, "h-10")}
											value={entry.key}
											onChange={event =>
												setEntry(
													index,
													"key",
													event.target.value
												)
											}
										/>
										<textarea
											aria-label={`Entry ${index + 1} value`}
											placeholder="Value"
											rows={1}
											maxLength={4_000}
											className={cn(
												fieldClass,
												"field-sizing-content min-h-10 resize-none py-2"
											)}
											value={entry.value}
											onChange={event =>
												setEntry(
													index,
													"value",
													event.target.value
												)
											}
										/>
										<button
											type="button"
											aria-label={`Remove entry ${index + 1}`}
											className="grid size-10 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground"
											onClick={() =>
												setLeaving(current =>
													new Set(current).add(key)
												)
											}
										>
											<Trash2
												aria-hidden="true"
												className="size-4"
											/>
										</button>
									</div>
								</LeavingRow>
							);
						})}
						<button
							type="button"
							disabled={table.entries.length >= entryLimit}
							className="flex w-fit items-center gap-2 rounded-sm py-1 text-[15.5px] font-medium text-lilac underline-offset-4 hover:underline disabled:opacity-50"
							onClick={() => {
								rows.add();
								change({
									entries: [...table.entries, { key: "", value: "" }]
								});
							}}
						>
							<Plus aria-hidden="true" className="size-4" />
							Add entry
						</button>
					</div>
				</div>

				<div className="grid gap-3">
					{error ? (
						<p
							role="alert"
							className="text-[15.5px] text-destructive animate-in fade-in"
						>
							{error}
						</p>
					) : null}
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="secondary">Cancel</Button>
						</DialogClose>
						<Button onClick={save}>{isNew ? "Create table" : "Apply"}</Button>
					</DialogFooter>
				</div>
			</DialogContent>
		</Dialog>
	);
}
