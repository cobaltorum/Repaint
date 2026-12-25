import { Catalog, type CatalogTableName } from "@repaint/database/catalog";
import { ArrowDown, ArrowUp, Check, ChevronDown, Plus, X } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { Segmented } from "@/components/Panel";
import { Button } from "@/components/ui/Button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList
} from "@/components/ui/Command";
import { Input } from "@/components/ui/Input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import {
	DURATION_UNITS,
	MAX_LIMIT,
	OPERATORS,
	columnsOf,
	fieldInfo,
	fieldLabel,
	isTable,
	tableOf,
	operatorsFor,
	valueSchema,
	type BuilderQuery,
	type Condition,
	type ConfigPaths,
	type Field,
	type FieldInfo,
	type FieldKind,
	type Operator
} from "@/lib/Query";
import { cn } from "@/lib/Utils";

/** Short names for kinds, shown next to columns. */
export const KIND_LABELS: Record<FieldKind, string> = {
	text: "text",
	int: "number",
	bigint: "big number",
	float: "number",
	bool: "yes/no",
	timestamp: "time",
	enum: "choice",
	json: "JSON",
	bytes: "bytes"
};

/** The paths inside config columns, which the server sends with the page. */
export const ConfigPathsContext = createContext<ConfigPaths>({});

const TABLES = Object.keys(Catalog).sort() as CatalogTableName[];

/** An empty query on a table. */
export function emptyQuery(table: string): BuilderQuery {
	return { table, where: [], columns: [], order: [], limit: 100 };
}

/**
 * The builder's blocks: table, where, columns, order and limit. Every choice comes from the
 * catalog, so a query built here is valid before it reaches the server.
 *
 * @param props The query, what changing it does, and a condition to open first.
 * @returns The blocks.
 */
export function Builder({
	query,
	onChange,
	openCondition,
	onOpened
}: {
	readonly query: BuilderQuery;
	readonly onChange: (query: BuilderQuery) => void;
	/** A condition whose editor opens on its own, such as a saved query's missing server ID. */
	readonly openCondition: number | null;
	readonly onOpened: () => void;
}): ReactNode {
	if (!isTable(query.table)) return null;

	const table = query.table;
	const set = (patch: Partial<BuilderQuery>): void => onChange({ ...query, ...patch });

	return (
		<div className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2.5 px-4 py-4 sm:px-5">
			<Block label="Table" isFirst>
				<TablePicker
					table={table}
					onPick={next => next !== table && onChange(emptyQuery(next))}
				/>
				{tableOf(table).doc ? (
					<p className="line-clamp-1 max-w-xl text-[14px] text-subtle">
						{tableOf(table).doc}
					</p>
				) : null}
			</Block>
			<Block label="Where">
				{query.where.map((condition, index) => (
					<ConditionChip
						key={`${index}-${fieldLabel(condition)}`}
						table={table}
						condition={condition}
						isOpenFirst={openCondition === index}
						onOpened={onOpened}
						onChange={next =>
							set({
								where: query.where.map((entry, at) =>
									at === index ? next : entry
								)
							})
						}
						onRemove={() =>
							set({ where: query.where.filter((_, at) => at !== index) })
						}
					/>
				))}
				<ConditionChip
					table={table}
					onChange={next => set({ where: [...query.where, next] })}
				/>
			</Block>
			<Block label="Columns">
				{query.columns.length ? (
					query.columns.map((field, index) => (
						<Chip
							key={fieldLabel(field)}
							onRemove={() =>
								set({
									columns: query.columns.filter((_, at) => at !== index)
								})
							}
						>
							<span className="flex items-center px-2.5">
								{fieldLabel(field)}
							</span>
						</Chip>
					))
				) : (
					<span className="text-[15px] text-subtle">All columns</span>
				)}
				<FieldPopover
					table={table}
					label="Show a column"
					isPathAllowed
					onPick={field =>
						!query.columns.some(
							entry => fieldLabel(entry) === fieldLabel(field)
						) && set({ columns: [...query.columns, field] })
					}
				/>
			</Block>
			<Block label="Order">
				{query.order.map((entry, index) => (
					<Chip
						key={entry.column}
						onRemove={() =>
							set({ order: query.order.filter((_, at) => at !== index) })
						}
					>
						<button
							type="button"
							className="flex h-full items-center gap-1.5 px-2.5 hover:text-white"
							aria-label={`${entry.column}, ${entry.direction === "asc" ? "lowest first" : "highest first"}. Switch.`}
							onClick={() =>
								set({
									order: query.order.map((item, at) =>
										at === index
											? {
													...item,
													direction:
														item.direction === "asc"
															? "desc"
															: "asc"
												}
											: item
									)
								})
							}
						>
							{entry.column}
							{entry.direction === "asc" ? (
								<ArrowUp className="size-3.5 text-lilac" />
							) : (
								<ArrowDown className="size-3.5 text-lilac" />
							)}
						</button>
					</Chip>
				))}
				{query.order.length < 4 ? (
					<FieldPopover
						table={table}
						label="Sort by a column"
						onPick={field =>
							!query.order.some(entry => entry.column === field.column) &&
							set({
								order: [
									...query.order,
									{ column: field.column, direction: "desc" }
								]
							})
						}
					/>
				) : null}
				<label className="ml-auto flex items-center gap-2 text-[15px] text-subtle">
					Limit
					<Input
						type="number"
						inputMode="numeric"
						min={1}
						max={MAX_LIMIT}
						value={query.limit}
						onChange={event => {
							const limit = Math.round(Number(event.target.value));

							if (limit >= 1 && limit <= MAX_LIMIT) set({ limit });
						}}
						className="h-9 w-[84px] text-[15px] tabular-nums md:text-[15px]"
					/>
				</label>
			</Block>
		</div>
	);
}

/**
 * One row of blocks: its name, on the rail that joins them, and what's in it.
 *
 * @param props The name, and what's in it.
 * @returns The block.
 */
function Block({
	label,
	isFirst = false,
	children
}: {
	readonly label: string;
	readonly isFirst?: boolean;
	readonly children: ReactNode;
}): ReactNode {
	return (
		<>
			<div className="relative flex min-h-9 items-center gap-3 pl-5 text-[15px] font-semibold text-muted-foreground">
				<span
					aria-hidden
					className={cn(
						"absolute left-[5px] w-px bg-border",
						isFirst ? "top-1/2 -bottom-2.5" : "-top-2.5 -bottom-2.5"
					)}
				/>
				<span
					aria-hidden
					className={cn(
						"absolute left-0 size-[11px] rounded-[3px] border",
						isFirst
							? "rotate-45 border-lilac/60 bg-card"
							: "border-border bg-card"
					)}
				/>
				{label}
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
		</>
	);
}

/**
 * A chip in a block, with a button that removes it.
 *
 * @param props What it holds, and what removing does.
 * @returns The chip.
 */
function Chip({
	children,
	onRemove
}: {
	readonly children: ReactNode;
	readonly onRemove: () => void;
}): ReactNode {
	return (
		<span className="flex h-9 animate-in items-stretch overflow-hidden rounded-lg bg-secondary text-[15px] font-medium duration-150 fade-in zoom-in-95">
			{children}
			<button
				type="button"
				aria-label="Remove"
				onClick={onRemove}
				className="grid w-8 place-items-center border-l border-background/60 text-subtle transition-colors hover:bg-control-hover hover:text-white"
			>
				<X className="size-4" />
			</button>
		</span>
	);
}

/**
 * The button that picks the table.
 *
 * @param props The table, and what picking another does.
 * @returns The picker.
 */
function TablePicker({
	table,
	onPick
}: {
	readonly table: CatalogTableName;
	readonly onPick: (table: CatalogTableName) => void;
}): ReactNode {
	const [isOpen, setOpen] = useState(false);

	return (
		<Popover open={isOpen} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button variant="secondary" className="h-9 gap-2 px-3 text-[15px]">
					{table}
					<ChevronDown className="size-4 text-subtle" />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-[360px] p-0">
				<Command>
					<CommandInput placeholder="Find a table" className="text-[15px]" />
					<CommandList className="max-h-[360px]">
						<CommandEmpty>No table has that name.</CommandEmpty>
						<CommandGroup>
							{TABLES.map(name => (
								<CommandItem
									key={name}
									value={name}
									onSelect={() => {
										onPick(name);
										setOpen(false);
									}}
									className="flex-col items-start gap-0 py-2"
								>
									<span className="flex w-full items-center text-[15px] font-medium">
										{name}
										{name === table ? (
											<Check className="ml-auto size-4 text-lilac" />
										) : null}
									</span>
									{tableOf(name).doc ? (
										<span className="line-clamp-1 text-[13.5px] text-subtle">
											{tableOf(name).doc}
										</span>
									) : null}
								</CommandItem>
							))}
						</CommandGroup>
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}

/**
 * A searchable list of a table's columns and, for config columns, the paths inside them.
 *
 * @param props The table, whether paths may be picked, and what picking does.
 * @returns The list.
 */
function FieldList({
	table,
	isPathAllowed,
	isFilterable = false,
	onPick
}: {
	readonly table: CatalogTableName;
	readonly isPathAllowed: boolean;
	/** Whether only fields that can be filtered on are listed. */
	readonly isFilterable?: boolean;
	readonly onPick: (field: Field) => void;
}): ReactNode {
	const [search, setSearch] = useState("");
	const columns = Object.entries(columnsOf(table));
	const jsonColumns = columns.filter(([, column]) => column.kind === "json");
	const configs = useContext(ConfigPathsContext);
	const paths = isPathAllowed
		? jsonColumns.flatMap(([name]) =>
				(configs[`${table}.${name}`] ?? []).map(entry => ({ column: name, ...entry }))
			)
		: [];
	const typed = search.trim().split(".");
	const customPath =
		isPathAllowed &&
		typed.length > 1 &&
		jsonColumns.some(([name]) => name === typed[0]) &&
		typed.slice(1).every(segment => /^[\w-]{1,64}$/.test(segment)) &&
		!paths.some(entry => `${entry.column}.${entry.path.join(".")}` === search.trim())
			? { column: typed[0] as string, path: typed.slice(1) }
			: null;

	return (
		<Command>
			<CommandInput
				placeholder={
					isPathAllowed && jsonColumns.length
						? "Find a column or config path"
						: "Find a column"
				}
				value={search}
				onValueChange={setSearch}
				className="text-[15px]"
			/>
			<CommandList className="max-h-[340px]">
				<CommandEmpty>No column matches.</CommandEmpty>
				{customPath ? (
					<CommandGroup>
						<CommandItem value={search} onSelect={() => onPick(customPath)}>
							Use the path {search.trim()}
						</CommandItem>
					</CommandGroup>
				) : null}
				<CommandGroup heading="Columns">
					{columns
						.filter(
							([, column]) => !isFilterable || operatorsFor(column).length > 0
						)
						.map(([name, column]) => (
							<CommandItem
								key={name}
								value={name}
								onSelect={() => onPick({ column: name })}
								className="flex-col items-start gap-0 py-2"
							>
								<span className="flex w-full items-baseline gap-2 text-[15px] font-medium">
									{name}
									<span className="ml-auto text-[13px] font-normal text-subtle">
										{column.isList ? "list of " : ""}
										{KIND_LABELS[column.kind]}
									</span>
								</span>
								{column.doc ? (
									<span className="line-clamp-2 text-[13.5px] text-subtle">
										{column.doc}
									</span>
								) : null}
							</CommandItem>
						))}
				</CommandGroup>
				{paths.length ? (
					<CommandGroup heading="Config paths">
						{paths
							.filter(entry => !isFilterable || entry.kind !== "json")
							.map(entry => {
								const label = `${entry.column}.${entry.path.join(".")}`;

								return (
									<CommandItem
										key={label}
										value={label}
										onSelect={() =>
											onPick({
												column: entry.column,
												path: entry.path
											})
										}
									>
										<span className="truncate text-[15px]">
											{entry.path.join(".")}
										</span>
										<span className="ml-auto shrink-0 pl-2 text-[13px] text-subtle">
											{KIND_LABELS[entry.kind]}
										</span>
									</CommandItem>
								);
							})}
					</CommandGroup>
				) : null}
			</CommandList>
		</Command>
	);
}

/**
 * A "+" button that picks a field.
 *
 * @param props The table, what the button is for, whether paths may be picked, and what picking does.
 * @returns The button and its list.
 */
function FieldPopover({
	table,
	label,
	isPathAllowed = false,
	onPick
}: {
	readonly table: CatalogTableName;
	readonly label: string;
	readonly isPathAllowed?: boolean;
	readonly onPick: (field: Field) => void;
}): ReactNode {
	const [isOpen, setOpen] = useState(false);

	return (
		<Popover open={isOpen} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button variant="secondary" size="icon" className="size-9" aria-label={label}>
					<Plus className="size-4" />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-[380px] p-0">
				<FieldList
					table={table}
					isPathAllowed={isPathAllowed}
					onPick={field => {
						onPick(field);
						setOpen(false);
					}}
				/>
			</PopoverContent>
		</Popover>
	);
}

/**
 * Gives an operator's starting value.
 *
 * @param op The operator.
 * @returns The value.
 */
function emptyValue(op: Operator): unknown {
	const kind = OPERATORS[op].value;

	if (kind === "duration") return { amount: 1, unit: "days" };
	if (kind === "many") return [];

	return undefined;
}

/**
 * Picks a sensible first operator and value for a field.
 *
 * @param info The field.
 * @param hasPath Whether it's inside JSON.
 * @returns The operator and value.
 */
function startFor(info: FieldInfo, hasPath: boolean): Pick<Condition, "op" | "value"> {
	const op = operatorsFor(info, hasPath)[0] ?? "isNull";

	return { op, value: emptyValue(op) };
}

/**
 * A condition in the where block, or the "+" that adds one. Its popover picks the field, then
 * the operator, then the value.
 *
 * @param props The table, the condition when it exists, and what changing or removing does.
 * @returns The chip and its popover.
 */
function ConditionChip({
	table,
	condition,
	isOpenFirst = false,
	onOpened,
	onChange,
	onRemove
}: {
	readonly table: CatalogTableName;
	readonly condition?: Condition;
	readonly isOpenFirst?: boolean;
	readonly onOpened?: () => void;
	readonly onChange: (condition: Condition) => void;
	readonly onRemove?: () => void;
}): ReactNode {
	const configs = useContext(ConfigPathsContext);
	const [isOpen, setOpen] = useState(isOpenFirst);
	const [draft, setDraft] = useState<Condition | null>(condition ?? null);
	const info = draft ? fieldInfo(table, draft, configs) : null;
	const isValid =
		draft !== null && typeof info === "object" && info !== null && isComplete(info, draft);

	useEffect(() => {
		if (isOpenFirst) onOpened?.();
	}, [isOpenFirst, onOpened]);

	const open = (next: boolean): void => {
		setOpen(next);

		if (next) setDraft(condition ?? null);
	};

	const apply = (): void => {
		if (!draft || !isValid) return;

		onChange(draft);
		setOpen(false);
	};

	const trigger = condition ? (
		<Chip onRemove={() => onRemove?.()}>
			<PopoverTrigger asChild>
				<button
					type="button"
					className="flex h-full items-center gap-1.5 px-2.5 text-left hover:text-white"
				>
					<span>{fieldLabel(condition)}</span>
					<span className="text-lilac">{OPERATORS[condition.op].label}</span>
					{OPERATORS[condition.op].value !== "none" ? (
						<span className="max-w-[220px] truncate">
							{describeValue(condition)}
						</span>
					) : null}
				</button>
			</PopoverTrigger>
		</Chip>
	) : (
		<PopoverTrigger asChild>
			<Button
				variant="secondary"
				size="icon"
				className="size-9"
				aria-label="Add a condition"
			>
				<Plus className="size-4" />
			</Button>
		</PopoverTrigger>
	);

	return (
		<Popover open={isOpen} onOpenChange={open}>
			{trigger}
			<PopoverContent align="start" className="w-[400px] p-0">
				{!draft || typeof info !== "object" || !info ? (
					<FieldList
						table={table}
						isPathAllowed
						isFilterable
						onPick={field => {
							const picked = fieldInfo(table, field, configs);

							if (typeof picked === "object")
								setDraft({
									...field,
									...startFor(picked, Boolean(field.path))
								});
						}}
					/>
				) : (
					<form
						className="grid gap-4 p-4"
						onSubmit={event => {
							event.preventDefault();
							apply();
						}}
					>
						<div className="flex items-center gap-2">
							<button
								type="button"
								onClick={() => setDraft(null)}
								className="flex h-9 min-w-0 items-center gap-2 rounded-lg bg-secondary px-3 text-[15px] font-medium hover:bg-control-hover"
							>
								<span className="truncate">{fieldLabel(draft)}</span>
								<ChevronDown className="size-4 shrink-0 text-subtle" />
							</button>
							<span className="text-[13.5px] text-subtle">
								{KIND_LABELS[info.kind]}
							</span>
						</div>
						<div
							className="flex flex-wrap gap-1.5"
							role="radiogroup"
							aria-label="Operator"
						>
							{operatorsFor(info, Boolean(draft.path)).map(op => (
								<button
									key={op}
									type="button"
									role="radio"
									aria-checked={draft.op === op}
									onClick={() =>
										setDraft({
											...draft,
											op,
											value:
												OPERATORS[op].value ===
												OPERATORS[draft.op].value
													? draft.value
													: emptyValue(op)
										})
									}
									className={cn(
										"h-8 rounded-md px-3 text-[14.5px] font-medium transition-colors",
										draft.op === op
											? "bg-primary text-white"
											: "bg-secondary text-muted-foreground hover:bg-control-hover hover:text-foreground"
									)}
								>
									{OPERATORS[op].label}
								</button>
							))}
						</div>
						<ValueInput
							key={`${fieldLabel(draft)}-${draft.op}`}
							info={info}
							op={draft.op}
							value={draft.value}
							onChange={value => setDraft({ ...draft, value })}
						/>
						<div className="flex justify-end gap-2">
							{condition ? (
								<Button
									type="button"
									variant="ghost"
									className="mr-auto text-destructive"
									onClick={() => {
										onRemove?.();
										setOpen(false);
									}}
								>
									Remove
								</Button>
							) : null}
							<Button type="submit" disabled={!isValid}>
								{condition ? "Update" : "Add"}
							</Button>
						</div>
					</form>
				)}
			</PopoverContent>
		</Popover>
	);
}

/**
 * Checks a condition's value is ready.
 *
 * @param info The field.
 * @param condition The condition.
 * @returns Whether it can be added.
 */
function isComplete(info: FieldInfo, condition: Condition): boolean {
	const expects = OPERATORS[condition.op].value;

	if (expects === "none") return true;
	if (expects === "duration") return true;
	if (expects === "many") return Array.isArray(condition.value) && condition.value.length > 0;

	return valueSchema(info).safeParse(condition.value).success;
}

/**
 * Writes a condition's value for its chip.
 *
 * @param condition The condition.
 * @returns The value, short.
 */
function describeValue(condition: Condition): string {
	const value = condition.value;

	if (value === undefined) return "…";
	if (Array.isArray(value)) return value.join(", ");
	if (typeof value === "object" && value && "unit" in value) {
		const duration = value as { readonly amount: number; readonly unit: string };

		return `${duration.amount} ${duration.unit}`;
	}
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value))
		return value
			.replace("T", " ")
			.replace(/:00(\.000)?Z$/, "")
			.replace(/\.\d+Z$/, "");

	return String(value);
}

/**
 * Reads a time someone typed, in UTC unless they gave a zone.
 *
 * @param text What they typed, such as "2026-12-20 14:00".
 * @returns The time as ISO text, or undefined.
 */
export function parseTime(text: string): string | undefined {
	const trimmed = text.trim();

	if (!trimmed) return undefined;

	const withTime = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00` : trimmed;
	const zoned = /(Z|[+-]\d{2}:?\d{2})$/i.test(withTime) ? withTime : `${withTime}Z`;
	const date = new Date(zoned.replace(" ", "T"));

	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * The value part of a condition, shaped by the field and operator.
 *
 * @param props The field, the operator, the value, and what changing it does.
 * @returns The input.
 */
function ValueInput({
	info,
	op,
	value,
	onChange
}: {
	readonly info: FieldInfo;
	readonly op: Operator;
	readonly value: unknown;
	readonly onChange: (value: unknown) => void;
}): ReactNode {
	const expects = OPERATORS[op].value;
	const [text, setText] = useState(() =>
		value === undefined || typeof value === "object" ? "" : String(value)
	);

	if (expects === "none") return null;

	if (expects === "duration") {
		const duration = (value ?? { amount: 1, unit: "days" }) as {
			amount: number;
			unit: (typeof DURATION_UNITS)[number];
		};

		return (
			<div className="flex flex-wrap items-center gap-2">
				<Input
					type="number"
					inputMode="numeric"
					min={1}
					aria-label="Amount"
					value={duration.amount}
					autoFocus
					onChange={event =>
						onChange({
							...duration,
							amount: Math.max(1, Math.round(Number(event.target.value)) || 1)
						})
					}
					className="h-10 w-[90px] text-[15px] tabular-nums md:text-[15px]"
				/>
				<Segmented
					label="Unit"
					value={duration.unit}
					options={DURATION_UNITS.map(unit => ({ value: unit, label: unit }))}
					onChange={unit => onChange({ ...duration, unit })}
				/>
			</div>
		);
	}

	if (expects === "many") {
		const picked = new Set(Array.isArray(value) ? (value as string[]) : []);

		return (
			<div className="flex max-h-[220px] flex-wrap gap-1.5 overflow-y-auto">
				{(info.values ?? []).map(option => {
					const isPicked = picked.has(option);

					return (
						<button
							key={option}
							type="button"
							aria-pressed={isPicked}
							onClick={() => {
								const next = new Set(picked);

								if (isPicked) next.delete(option);
								else next.add(option);

								onChange([...next]);
							}}
							className={cn(
								"flex h-8 items-center gap-1.5 rounded-md px-3 text-[14.5px] font-medium transition-colors",
								isPicked
									? "bg-lilac/20 text-mist ring-1 ring-lilac/50"
									: "bg-secondary text-muted-foreground hover:bg-control-hover hover:text-foreground"
							)}
						>
							{isPicked ? <Check className="size-3.5" /> : null}
							{option}
						</button>
					);
				})}
			</div>
		);
	}

	const kind = info.kind;
	const isNumber = kind === "int" || kind === "float";
	const parsedTime = kind === "timestamp" ? parseTime(text) : undefined;

	return (
		<div className="grid gap-1.5">
			<Input
				aria-label="Value"
				autoFocus
				inputMode={isNumber || kind === "bigint" ? "decimal" : undefined}
				placeholder={
					kind === "timestamp"
						? "2026-12-20 14:00, in UTC"
						: kind === "bigint"
							? "A whole number"
							: isNumber
								? "A number"
								: "Text"
				}
				value={text}
				onChange={event => {
					const next = event.target.value;

					setText(next);

					if (kind === "timestamp") onChange(parseTime(next));
					else if (isNumber) onChange(next.trim() === "" ? undefined : Number(next));
					else onChange(next);
				}}
				className="h-10 text-[15px] md:text-[15px]"
			/>
			{kind === "timestamp" && text.trim() ? (
				<span
					className={cn(
						"text-[13.5px]",
						parsedTime ? "text-subtle" : "text-destructive"
					)}
				>
					{parsedTime
						? `Read as ${parsedTime.replace("T", " ").replace(/\.\d+Z$/, "")} UTC`
						: "That isn't a time Repaint can read."}
				</span>
			) : null}
		</div>
	);
}
