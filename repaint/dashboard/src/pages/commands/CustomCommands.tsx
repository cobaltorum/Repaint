import { Link, useNavigate } from "@tanstack/react-router";
import type { RawGuildConfig } from "@repaint/config";
import {
	ChevronDown,
	Copy,
	Download,
	EllipsisVertical,
	Plus,
	Table2,
	Trash2,
	Upload
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Switch } from "@/components/ui/Switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/Tooltip";
import { useDraft } from "@/lib/Draft";
import { downloadText, readTableFile, writeTableCsv } from "@/lib/TableFiles";
import { cn } from "@/lib/Utils";
import { TableDialog, type Table } from "@/pages/commands/TableDialog";

type CustomCommand = RawGuildConfig["commands"]["custom"][number];

/**
 * The most custom commands and tables any plan allows; past the server's own limit, the rest are
 * paused rather than removed.
 */
const MOST_COMMANDS = 50;
const MOST_TABLES = 20;

/**
 * A name based on another that no command or table here uses yet, such as warn-2.
 *
 * @param base The name to start from.
 * @param taken The names already used.
 * @param separator What joins the name and its number.
 * @returns The free name.
 */
function freeName(base: string, taken: ReadonlySet<string>, separator = "-"): string {
	let name = base.slice(0, 32);

	for (let index = 2; taken.has(name); index++)
		name = `${base.slice(0, 28)}${separator}${index}`;

	return name;
}

/**
 * Commands › Custom commands: the server's own commands, and the tables they look values up in.
 */
export function CustomCommands() {
	const { workspace, draft, update } = useDraft();
	const navigate = useNavigate();
	const file = useRef<HTMLInputElement>(null);
	const [importError, setImportError] = useState("");
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const commands = draft.commands.custom;
	const limit = workspace.limits.custom_commands;
	const isFull = commands.length >= Math.min(limit, MOST_COMMANDS);
	const taken = new Set(commands.flatMap(command => [command.name, ...command.aliases]));

	/** Adds a command and opens it in the editor. */
	const add = (command: CustomCommand) => {
		update(config => void config.commands.custom.push(command));
		void navigate({
			to: "/$guildId/$page/$",
			params: {
				guildId: workspace.server.id,
				page: "commands",
				_splat: `custom/${command.name}`
			},
			resetScroll: false
		});
	};

	const importCommand = async (chosen: File) => {
		try {
			const parsed: unknown = JSON.parse(await chosen.text());

			if (
				!parsed ||
				typeof parsed !== "object" ||
				typeof (parsed as { name?: unknown }).name !== "string"
			)
				throw new Error("This file isn't a custom command.");

			setImportError("");
			// Saving checks the rest, and the editor shows any problems before then.
			add({
				...(parsed as CustomCommand),
				name: freeName((parsed as CustomCommand).name, taken),
				aliases: []
			});
		} catch (caught) {
			setImportError(
				caught instanceof SyntaxError
					? "This file isn't valid JSON."
					: (caught as Error).message
			);
		}
	};

	return (
		<>
			<SubpageHeader
				title="Custom"
				actions={
					<>
						<Button
							variant="secondary"
							className="rounded-md"
							disabled={isFull}
							onClick={() => file.current?.click()}
						>
							<Upload aria-hidden="true" />
							Import
						</Button>
						<input
							ref={file}
							type="file"
							accept="application/json,.json"
							hidden
							onChange={event => {
								const chosen = event.target.files?.[0];

								event.target.value = "";
								if (chosen) void importCommand(chosen);
							}}
						/>
						<NewCommandMenu
							disabled={isFull}
							onCreate={preset =>
								add({
									...structuredClone(preset.command),
									name: freeName(
										preset.name === "Blank"
											? "command"
											: preset.name
													.toLowerCase()
													.replace(/\s+/g, "-"),
										taken
									)
								})
							}
						/>
					</>
				}
			>
				<p className="mt-2 text-base text-muted-foreground">
					{commands.length} of {limit} commands on your plan.
					{isFull ? " Remove one to add another." : null}
				</p>
			</SubpageHeader>

			{importError ? (
				<p
					role="alert"
					className="mb-3 text-[15.5px] text-destructive animate-in fade-in"
				>
					{importError}
				</p>
			) : null}

			{commands.length ? (
				<div className="mb-8 divide-y divide-white/[0.06] overflow-hidden rounded-lg bg-card">
					{commands.map((command, index) => (
						<CommandRow
							key={command.name}
							command={command}
							isPaused={index >= limit}
							isLeaving={leaving.has(command.name)}
							isOnly={commands.every(entry => leaving.has(entry.name))}
							canDuplicate={!isFull}
							onToggle={enabled =>
								update(
									config =>
										void (config.commands.custom[index]!.enabled =
											enabled)
								)
							}
							onDuplicate={() =>
								update(
									config =>
										void config.commands.custom.splice(index + 1, 0, {
											...structuredClone(command),
											name: freeName(
												`${command.name}-copy`,
												taken
											),
											aliases: []
										})
								)
							}
							onDelete={() =>
								setLeaving(current => new Set(current).add(command.name))
							}
							onGone={() => {
								setLeaving(
									current =>
										new Set(
											[...current].filter(
												name => name !== command.name
											)
										)
								);
								update(
									config =>
										void (config.commands.custom =
											config.commands.custom.filter(
												entry => entry.name !== command.name
											))
								);
							}}
						/>
					))}
				</div>
			) : (
				<p className="mb-8 rounded-lg bg-card px-5 py-[29px] text-center text-[15.5px] text-muted-foreground animate-in fade-in">
					No custom commands yet. Start one from New command, or import one someone
					shared.
				</p>
			)}

			<Tables />
		</>
	);
}

/**
 * The menu that starts a command from a preset: blank, a punishment, or a member review.
 */
function NewCommandMenu({
	disabled,
	onCreate
}: {
	readonly disabled: boolean;
	readonly onCreate: (preset: {
		readonly name: string;
		readonly command: CustomCommand;
	}) => void;
}) {
	const { workspace } = useDraft();
	const [blank, ...rest] = workspace.presets;
	const groups = [
		{ label: "Punishments", presets: rest.filter(preset => preset.name !== "Member review") },
		{ label: "Moderation", presets: rest.filter(preset => preset.name === "Member review") }
	].filter(group => group.presets.length);

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button disabled={disabled} className="group rounded-md">
					<Plus aria-hidden="true" />
					New command
					<ChevronDown
						aria-hidden="true"
						className="transition-transform duration-200 group-data-[state=open]:rotate-180"
					/>
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" sideOffset={8} className="min-w-52">
				{blank ? (
					<DropdownMenuItem
						className="py-2 text-[15.5px]"
						onSelect={() => onCreate(blank)}
					>
						Blank command
					</DropdownMenuItem>
				) : null}
				{groups.map(group => (
					<div key={group.label}>
						<DropdownMenuSeparator />
						<DropdownMenuLabel className="text-sm text-muted-foreground">
							{group.label}
						</DropdownMenuLabel>
						{group.presets.map(preset => (
							<DropdownMenuItem
								key={preset.name}
								className="py-2 text-[15.5px]"
								onSelect={() => onCreate(preset)}
							>
								{preset.name}
							</DropdownMenuItem>
						))}
					</div>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * One custom command: its name and what it does, which open its editor, with its switch and a menu
 * to duplicate, export, or delete it. Deleting slides it out before it's removed.
 */
function CommandRow({
	command,
	isPaused,
	isLeaving,
	isOnly,
	canDuplicate,
	onToggle,
	onDuplicate,
	onDelete,
	onGone
}: {
	readonly command: CustomCommand;
	/** Whether it's past the plan's limit, so it doesn't run. */
	readonly isPaused: boolean;
	readonly isLeaving: boolean;
	/** Whether every command is leaving, so this one goes at once. */
	readonly isOnly: boolean;
	readonly canDuplicate: boolean;
	readonly onToggle: (enabled: boolean) => void;
	readonly onDuplicate: () => void;
	readonly onDelete: () => void;
	readonly onGone: () => void;
}) {
	const { workspace } = useDraft();

	return (
		<LeavingRow isLeaving={isLeaving} isOnly={isOnly} onGone={onGone}>
			<div className="flex items-center gap-4 py-3.5 pr-3 pl-5 max-sm:gap-2.5 max-sm:pl-4">
				<Link
					to="/$guildId/$page/$"
					params={{
						guildId: workspace.server.id,
						page: "commands",
						_splat: `custom/${command.name}`
					}}
					resetScroll={false}
					className={cn(
						"grid min-w-0 flex-1 gap-0.5 rounded-sm transition-opacity duration-200 outline-none focus-visible:ring-2 focus-visible:ring-ring",
						!command.enabled && "opacity-45"
					)}
				>
					<span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
						<span className="text-lg font-semibold tracking-[-0.01em] hover:underline">
							{command.name}
						</span>
						{command.aliases.length ? (
							<span className="text-[15px] text-subtle">
								also {command.aliases.join(", ")}
							</span>
						) : null}
						{!command.enabled ? (
							<span className="text-[15px] text-muted-foreground">Off</span>
						) : null}
					</span>
					<span className="text-[15.5px] text-muted-foreground">
						{command.description}
					</span>
				</Link>
				{isPaused ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<span
								tabIndex={0}
								className="shrink-0 rounded-sm bg-secondary px-2 py-1 text-sm text-muted-foreground"
							>
								Paused
							</span>
						</TooltipTrigger>
						<TooltipContent
							side="top"
							sideOffset={6}
							className="max-w-72 px-3 py-2 text-[14.5px]"
						>
							Your plan runs fewer commands than this server has, so this one
							doesn't run.
						</TooltipContent>
					</Tooltip>
				) : null}
				<Switch
					checked={command.enabled}
					aria-label={`${command.name} enabled`}
					onCheckedChange={onToggle}
				/>
				<RowMenu label={`Options for ${command.name}`}>
					<DropdownMenuItem
						className="gap-2.5 py-2 text-[15.5px]"
						disabled={!canDuplicate}
						onSelect={onDuplicate}
					>
						<Copy aria-hidden="true" />
						Duplicate
					</DropdownMenuItem>
					<DropdownMenuItem
						className="gap-2.5 py-2 text-[15.5px]"
						onSelect={() =>
							downloadText(
								`${command.name}.json`,
								JSON.stringify(command, null, "\t"),
								"application/json"
							)
						}
					>
						<Download aria-hidden="true" />
						Export
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						variant="destructive"
						className="gap-2.5 py-2 text-[15.5px]"
						onSelect={onDelete}
					>
						<Trash2 aria-hidden="true" />
						Delete
					</DropdownMenuItem>
				</RowMenu>
			</div>
		</LeavingRow>
	);
}

/**
 * A list row that fades in when added, and folds away before it's removed.
 */
export function LeavingRow({
	isLeaving,
	isOnly = false,
	isNew = false,
	fadesIn = true,
	onGone,
	children
}: {
	readonly isLeaving: boolean;
	/**
	 * Whether every row in its list is leaving. The row then goes at once, so the list's empty
	 * message takes its place instead of the list folding shut and the message opening after.
	 */
	readonly isOnly?: boolean;
	/** Whether it was just added, so it unfolds instead of only fading in. */
	readonly isNew?: boolean;
	/** Whether it fades in when first shown. Off when its whole list already animates in. */
	readonly fadesIn?: boolean;
	/** Called once it has folded away, to remove it. */
	readonly onGone: () => void;
	readonly children: ReactNode;
}) {
	const [isFolded, setFolded] = useState(isNew);
	const [isUnfolding, setUnfolding] = useState(isNew);
	const ref = useRef<HTMLDivElement>(null);
	// The gap of a flex column it sits in, taken back while folded, so the gap doesn't stay behind a
	// row folded shut and then vanish at once, or appear at once before a new row unfolds.
	const [gap, setGap] = useState(0);
	// Off until a frame after the gap is measured, so taking it back doesn't animate.
	const [canAnimate, setCanAnimate] = useState(false);

	useLayoutEffect(() => {
		const parent = ref.current?.parentElement;

		if (parent && getComputedStyle(parent).display.includes("flex"))
			setGap(parseFloat(getComputedStyle(parent).rowGap) || 0);
	}, []);

	useEffect(() => {
		const frame = requestAnimationFrame(() => setCanAnimate(true));

		return () => cancelAnimationFrame(frame);
	}, []);

	useEffect(() => {
		if (isLeaving && isOnly) onGone();
	}, [isLeaving, isOnly]);

	useEffect(() => {
		if (!isFolded || !canAnimate) return;

		// A frame folded first, so the browser has a height to unfold from.
		const frame = requestAnimationFrame(() => setFolded(false));

		return () => cancelAnimationFrame(frame);
	}, [isFolded, canAnimate]);

	return (
		<div
			ref={ref}
			inert={isLeaving}
			style={{ marginTop: isLeaving || isFolded ? -gap : 0 }}
			className={cn(
				"grid duration-200 ease-out-quint",
				canAnimate && "transition-[grid-template-rows,opacity,margin-top]",
				!isNew && fadesIn && "animate-in fade-in",
				isLeaving || isFolded
					? "grid-rows-[0fr] opacity-0"
					: "grid-rows-[1fr] opacity-100"
			)}
			onTransitionEnd={event => {
				if (event.target !== event.currentTarget || event.propertyName !== "opacity")
					return;
				if (isLeaving) onGone();
				else setUnfolding(false);
			}}
		>
			{/* Only clips while folding, so focus rings and suggestion lists show. */}
			<div className={cn("min-h-0", (isLeaving || isUnfolding) && "overflow-hidden")}>
				{children}
			</div>
		</div>
	);
}

/**
 * A row's ⋯ menu.
 */
function RowMenu({ label, children }: { readonly label: string; readonly children: ReactNode }) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<button
					type="button"
					aria-label={label}
					className="grid size-9 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground data-[state=open]:bg-control-hover data-[state=open]:text-foreground"
				>
					<EllipsisVertical aria-hidden="true" className="size-[18px]" />
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" sideOffset={6} className="min-w-44">
				{children}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The tables commands look values up in, such as answers by question, and that slash command
 * options can suggest from.
 */
function Tables() {
	const { workspace, draft, update } = useDraft();
	const file = useRef<HTMLInputElement>(null);
	const [importError, setImportError] = useState("");
	const [editing, setEditing] = useState<{ index: number; table: Table } | null>(null);
	const [isOpen, setOpen] = useState(false);
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const tables = draft.commands.tables;
	const limit = workspace.limits.custom_command_tables;
	const isFull = tables.length >= Math.min(limit, MOST_TABLES);

	const open = (index: number, table: Table) => {
		setEditing({ index, table });
		setOpen(true);
	};

	const importTable = async (chosen: File) => {
		try {
			const table = await readTableFile(chosen);
			const index = tables.findIndex(entry => entry.name === table.name);

			if (index === -1 && isFull)
				throw new Error(`This server already has ${tables.length} tables.`);

			setImportError("");
			open(index, {
				name: table.name,
				description: index === -1 ? "" : tables[index]!.description,
				entries: [...table.entries]
			});
		} catch (caught) {
			setImportError((caught as Error).message);
		}
	};

	return (
		<section>
			<div className="mb-2.5 flex flex-wrap items-end justify-between gap-3">
				<div className="ml-1 grid gap-0.5">
					<h2 className="text-[17px] font-bold tracking-[-0.01em] text-muted-foreground">
						Tables
					</h2>
					<p className="text-[15.5px] text-muted-foreground">
						Keys and values a{" "}
						<span className="rounded-sm bg-primary/15 px-1.5 py-0.5 font-semibold whitespace-nowrap text-lilac">
							Look up
						</span>{" "}
						step finds, and that options can suggest as members type.{" "}
						{tables.length} of {limit} on your plan.
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Button
						variant="secondary"
						className="rounded-md"
						onClick={() => file.current?.click()}
					>
						<Upload aria-hidden="true" />
						Import
					</Button>
					<input
						ref={file}
						type="file"
						accept=".csv,text/csv,.json,application/json"
						hidden
						onChange={event => {
							const chosen = event.target.files?.[0];

							event.target.value = "";
							if (chosen) void importTable(chosen);
						}}
					/>
					<Button
						variant="secondary"
						className="rounded-md"
						disabled={isFull}
						onClick={() =>
							open(-1, {
								name: freeName(
									"faq",
									new Set(tables.map(table => table.name)),
									"_"
								),
								description: "",
								entries: [{ key: "", value: "" }]
							})
						}
					>
						<Plus aria-hidden="true" />
						New table
					</Button>
				</div>
			</div>

			{importError ? (
				<p
					role="alert"
					className="mb-3 text-[15.5px] text-destructive animate-in fade-in"
				>
					{importError}
				</p>
			) : null}

			{tables.length ? (
				<div className="divide-y divide-white/[0.06] overflow-hidden rounded-lg bg-card">
					{tables.map((table, index) => (
						<LeavingRow
							key={table.name}
							isLeaving={leaving.has(table.name)}
							isOnly={tables.every(entry => leaving.has(entry.name))}
							onGone={() => {
								setLeaving(
									current =>
										new Set(
											[...current].filter(
												name => name !== table.name
											)
										)
								);
								update(
									config =>
										void (config.commands.tables =
											config.commands.tables.filter(
												entry => entry.name !== table.name
											))
								);
							}}
						>
							<div className="flex items-center gap-4 py-3 pr-3 pl-5 max-sm:gap-2 max-sm:pl-4">
								<button
									type="button"
									className="flex min-w-0 flex-1 items-center gap-x-3.5 gap-y-1 rounded-sm text-left max-sm:flex-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring"
									onClick={() => open(index, structuredClone(table))}
								>
									<Table2
										aria-hidden="true"
										className="size-5 shrink-0 text-subtle max-sm:hidden"
									/>
									<span className="grid min-w-0 flex-1 gap-0.5 max-sm:basis-full">
										<span className="flex items-center gap-2 text-lg font-semibold tracking-[-0.01em]">
											{table.name}
											{index >= limit ? (
												<span className="rounded-sm bg-secondary px-2 py-0.5 text-sm font-normal text-muted-foreground">
													Paused
												</span>
											) : null}
										</span>
										{table.description ? (
											<span className="text-[15.5px] text-muted-foreground">
												{table.description}
											</span>
										) : null}
									</span>
									<span className="shrink-0 text-[15.5px] text-muted-foreground">
										{table.entries.length}{" "}
										{table.entries.length === 1 ? "entry" : "entries"}
									</span>
								</button>
								<RowMenu label={`Options for the ${table.name} table`}>
									<DropdownMenuItem
										className="gap-2.5 py-2 text-[15.5px]"
										onSelect={() =>
											downloadText(
												`${table.name}.csv`,
												writeTableCsv(table.entries),
												"text/csv"
											)
										}
									>
										<Download aria-hidden="true" />
										Export as CSV
									</DropdownMenuItem>
									<DropdownMenuSeparator />
									<DropdownMenuItem
										variant="destructive"
										className="gap-2.5 py-2 text-[15.5px]"
										onSelect={() =>
											setLeaving(current =>
												new Set(current).add(table.name)
											)
										}
									>
										<Trash2 aria-hidden="true" />
										Delete
									</DropdownMenuItem>
								</RowMenu>
							</div>
						</LeavingRow>
					))}
				</div>
			) : (
				<p className="rounded-lg bg-card px-5 py-8 text-center text-[15.5px] text-muted-foreground animate-in fade-in">
					No tables yet. Make one for answers a command looks up, such as rules by
					number.
				</p>
			)}

			<TableDialog
				open={isOpen}
				editing={editing}
				takenNames={
					new Set(
						tables
							.filter((_, position) => position !== editing?.index)
							.map(table => table.name)
					)
				}
				entryLimit={workspace.limits.custom_command_table_entries}
				onOpenChange={setOpen}
				onSave={table =>
					update(config => {
						if (editing && editing.index !== -1)
							config.commands.tables[editing.index] = table;
						else config.commands.tables.push(table);
					})
				}
			/>
		</section>
	);
}
