import type { ResponseVariableDefinitions } from "@repaint/responses";
import { ChevronRight, GitBranch, Repeat, Settings2, Workflow } from "lucide-react";
import {
	Fragment,
	createContext,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode
} from "react";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import { Switch } from "@/components/ui/Switch";
import { cn } from "@/lib/Utils";
import { LeavingRow } from "@/pages/commands/CustomCommands";
import {
	ExpressionField,
	Issue,
	Select,
	TEXT_INPUT,
	TemplateTextField
} from "@/pages/commands/editor/Fields";
import { matchKeys } from "@/pages/commands/editor/Steps";

import { DISCORD } from "./DiscordMessage";
import { useSuggest } from "./Suggest";
import {
	getAt,
	isObject,
	isWithin,
	logicKind,
	setAt,
	setText,
	listsInScope,
	variablesInScope,
	type Template,
	type TemplatePath
} from "./Template";

/**
 * What every part of the canvas needs: the message, how to change it, and its variables.
 */
export interface CanvasContext {
	readonly template: Template;
	readonly variables: ResponseVariableDefinitions;
	/** Replaces the message. Changes with the same group share one undo step. */
	readonly onChange: (template: Template, group?: string) => void;
	readonly onOpenRaw: () => void;
	/** The names of the files sent with the message, for file blocks. */
	readonly files: readonly string[];
	/**
	 * Switches between the classic and advanced layouts, asking first. `then` changes the switched
	 * message, such as adding the part that needed the switch.
	 */
	readonly onSwitchLayout: (toBlocks: boolean, then?: (template: Template) => Template) => void;
}

/**
 * Tells the editor a settings dialog or popover is open, so it waits to check the message until
 * it closes instead of flagging settings that are only half made.
 */
export const HoldChecks = createContext<(isHeld: boolean) => void>(() => undefined);

export function useHoldChecks(isOpen: boolean): void {
	const hold = useContext(HoldChecks);

	useEffect(() => {
		if (!isOpen) return;

		hold(true);

		return () => hold(false);
	}, [isOpen, hold]);
}

/** A problem the compiler found, with where it is. */
export interface PartProblem {
	readonly path: TemplatePath;
	readonly message: string;
}

/**
 * Checks the whole message on demand, for settings that won't close while their part has a
 * problem. `template` changes with every edit, so a shown problem can be checked again.
 */
export const PartChecks = createContext<{
	readonly template: unknown;
	readonly check: () => Promise<PartProblem | null>;
}>({ template: null, check: () => Promise.resolve(null) });

/** The problem the open settings show, so a field can show it under itself. */
export const ShownProblem = createContext<PartProblem | null>(null);

/** Whether a problem sits in a condition or repeat's own settings at a path. */
export function isLogicProblem(problem: TemplatePath, path: TemplatePath): boolean {
	return ["$if", "$each", "$as", "$separator"].some(key => isWithin(problem, [...path, key]));
}

/**
 * Keeps settings open while their part has a problem: closing checks the message first and shows
 * the part's problem instead of closing. Once shown, the problem is checked again as it's edited.
 */
export function usePartCheck(owns: (path: TemplatePath) => boolean) {
	const { template, check } = useContext(PartChecks);
	const [problem, setProblem] = useState<PartProblem | null>(null);
	const latest = useRef(owns);

	useEffect(() => {
		latest.current = owns;
	});

	const find = async () => {
		const found = await check();

		return found && latest.current(found.path) ? found : null;
	};

	useEffect(() => {
		if (!problem) return;

		const timer = setTimeout(() => void find().then(setProblem), 400);

		return () => clearTimeout(timer);
		// Only an edit makes it worth checking again.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [template]);

	return {
		problem,
		clear: () => setProblem(null),
		/** Closes if the part has no problem, and shows it otherwise. */
		tryClose: async (close: () => void) => {
			const found = await find();

			setProblem(found);
			if (!found) close();
		}
	};
}

/** The variables a part can use, including a repeat's item. */
export function scopeAt(context: CanvasContext, path: TemplatePath): ResponseVariableDefinitions {
	return variablesInScope(context.template, context.variables, path);
}

/**
 * Points to Raw for a part the canvas can't edit.
 */
export function RawNote({
	children,
	onOpenRaw
}: {
	readonly children: ReactNode;
	readonly onOpenRaw: () => void;
}) {
	return (
		<div
			className={cn(
				"flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[6px] border border-white/[0.06] bg-black/10 px-3 py-2.5 text-[14px]",
				DISCORD.muted
			)}
		>
			<span className="min-w-0 flex-1">{children}</span>
			<button
				type="button"
				className="font-medium text-[#c9cdfb] hover:underline"
				onClick={onOpenRaw}
			>
				Open Raw
			</button>
		</div>
	);
}

/**
 * Text written straight onto the message, with a { } button and `$` suggestions for variables,
 * and a counter near Discord's limit.
 */
export function CanvasText({
	context,
	path,
	label,
	placeholder,
	limit,
	multiline = false,
	className
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly label: string;
	readonly placeholder: string;
	readonly limit?: number;
	readonly multiline?: boolean;
	readonly className?: string;
}) {
	const { template, onChange, onOpenRaw } = context;
	const input = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
	const value = getAt(template, path);
	const text = typeof value === "string" ? value : "";
	const group = JSON.stringify(path);
	const variables = scopeAt(context, path);
	const write = (next: string) => onChange(setText(template, path, next), group);
	const suggest = useSuggest({
		input,
		value: text,
		source: { mode: "template", variables },
		onChange: write
	});

	// Text that repeats for each item or depends on a condition, such as a list of evidence, is
	// edited inside the same frame parts use, one text box per version.
	if (logicKind(value) === "condition" || logicKind(value) === "loop")
		return (
			<LogicEntry context={context} path={path} noun={`the ${label.toLowerCase()}`}>
				{inner => (
					<CanvasText
						context={context}
						path={inner}
						label={label}
						placeholder={placeholder}
						limit={limit}
						multiline={multiline}
						className={className}
					/>
				)}
			</LogicEntry>
		);

	if (value !== undefined && typeof value !== "string")
		return <RawNote onOpenRaw={onOpenRaw}>{label} isn&apos;t plain text.</RawNote>;

	const shared = {
		...suggest.fieldProps,
		ref: input,
		"aria-label": label,
		placeholder,
		value: text,
		spellCheck: multiline,
		autoComplete: "off",
		className: cn(
			"w-full min-w-0 rounded-[4px] bg-transparent px-1.5 py-0.5 outline-none ring-1 ring-transparent transition-[background-color,box-shadow] duration-150 placeholder:text-[#6d6f78] hover:ring-white/[0.08] focus:bg-black/15 focus:ring-[#5865f2]/70",
			multiline && "field-sizing-content min-h-[1.75em] resize-none leading-[1.375]",
			className
		),
		onChange: (event: { target: { value: string } }) => write(event.target.value)
	};
	const isNear = limit !== undefined && text.length > limit * 0.8;
	const collections = listsInScope(template, context.variables, path);
	const canRepeat = collections.length > 0;

	return (
		<div className="group relative -mx-1.5">
			{multiline ? (
				<textarea rows={1} {...shared} className={cn(shared.className, "pr-8")} />
			) : (
				<input type="text" {...shared} />
			)}
			{multiline ? (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={`Repeat or condition for ${label.toLowerCase()}`}
							title="Repeat or condition"
							className="absolute top-0 right-0.5 grid size-7 place-items-center rounded-[5px] text-[#949ba4] opacity-0 transition-[opacity,background-color,color] duration-150 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-white/[0.08] hover:text-white focus-visible:opacity-100 data-[state=open]:bg-white/[0.1] data-[state=open]:text-white data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
						>
							<Workflow aria-hidden="true" className="size-4" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-56">
						<DropdownMenuItem
							disabled={!canRepeat}
							onSelect={() =>
								onChange(
									setAt(template, path, {
										$each: collections[0],
										$as: freeAlias(variables),
										$template: text,
										$separator: "\n"
									}) as Template
								)
							}
						>
							<Repeat aria-hidden="true" />
							Repeat for each list item
						</DropdownMenuItem>
						<DropdownMenuItem
							onSelect={() =>
								onChange(
									setAt(template, path, {
										$if: "",
										$then: text
									}) as Template
								)
							}
						>
							<GitBranch aria-hidden="true" />
							Only show when…
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
			{suggest.list}
			{isNear ? (
				<span
					className={cn(
						"absolute right-2 -bottom-4 text-[12px] tabular-nums",
						text.length > limit ? "text-[#f23f43]" : DISCORD.muted
					)}
				>
					{text.length.toLocaleString("en")} / {limit.toLocaleString("en")}
				</span>
			) : null}
		</div>
	);
}

/**
 * An icon button on the canvas that opens a small settings popover.
 */
export function PartSettings({
	label,
	title,
	description,
	icon: Icon = Settings2,
	isSet = false,
	owns,
	children
}: {
	readonly label: string;
	readonly title: string;
	readonly description?: string;
	readonly icon?: typeof Settings2;
	/** Shows the button lit, for a part that has something set, such as an image. */
	readonly isSet?: boolean;
	/** Which problems belong to these settings; with it, they don't close until those are fixed. */
	readonly owns?: (path: TemplatePath) => boolean;
	readonly children: ReactNode;
}) {
	const [isOpen, setOpen] = useState(false);
	const part = usePartCheck(owns ?? (() => false));

	useHoldChecks(isOpen);

	return (
		<Popover
			open={isOpen}
			onOpenChange={next => {
				if (next) {
					part.clear();
					setOpen(true);
				} else if (owns) void part.tryClose(() => setOpen(false));
				else setOpen(false);
			}}
		>
			<PopoverTrigger asChild>
				<button
					type="button"
					aria-label={label}
					title={label}
					className={cn(
						"grid size-8 shrink-0 place-items-center rounded-[5px] transition-colors hover:bg-white/[0.08] hover:text-white data-[state=open]:bg-white/[0.1] data-[state=open]:text-white",
						isSet ? "text-[#c9cdfb]" : "text-[#949ba4]"
					)}
				>
					<Icon aria-hidden="true" className="size-[18px]" />
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={6}
				collisionPadding={12}
				// Follows its button every frame, so it moves with the canvas instead of jumping.
				updatePositionStrategy="always"
				className="grid max-h-[var(--radix-popover-content-available-height)] w-[min(400px,calc(100vw-32px))] gap-4 overflow-y-auto rounded-[8px] border-0 bg-card p-4 shadow-[0_16px_40px_rgb(0_0_0/0.55)]"
			>
				<div className="grid gap-0.5">
					<span className="text-[16px] font-semibold">{title}</span>
					{description ? (
						<span className="text-[14.5px] text-muted-foreground">
							{description}
						</span>
					) : null}
				</div>
				<ShownProblem value={part.problem}>{children}</ShownProblem>
				<Reveal
					isOpen={Boolean(part.problem) && part.problem?.path.at(-1) !== "$if"}
					gap={16}
				>
					{part.problem ? <Issue>{part.problem.message}</Issue> : null}
				</Reveal>
			</PopoverContent>
		</Popover>
	);
}

/**
 * A labelled text setting, with variables.
 */
export function PopoverText({
	context,
	path,
	label,
	placeholder,
	multiline
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly label: string;
	readonly placeholder?: string;
	readonly multiline?: boolean;
}) {
	const value = getAt(context.template, path);

	return (
		<label className="grid gap-1.5">
			<span className="text-[14.5px] font-medium">{label}</span>
			{value === undefined || typeof value === "string" ? (
				<TemplateTextField
					hasVariableMenu={false}
					label={label}
					value={value ?? ""}
					placeholder={placeholder}
					multiline={multiline}
					variables={scopeAt(context, path)}
					onChange={next =>
						context.onChange(
							setText(context.template, path, next),
							JSON.stringify(path)
						)
					}
				/>
			) : (
				<span className="text-[14.5px] text-muted-foreground">
					Changes with a condition; edit it in Raw.
				</span>
			)}
		</label>
	);
}

/**
 * A row of choices where one is picked, such as a button's colour or a divider's size.
 */
export function Segments<T extends string | number>({
	label,
	value,
	options,
	onChange
}: {
	readonly label: string;
	readonly value: T;
	readonly options: readonly (readonly [T, string, boolean?])[];
	readonly onChange: (value: T) => void;
}) {
	return (
		<div
			role="radiogroup"
			aria-label={label}
			className="flex flex-wrap gap-1 rounded-[7px] bg-secondary p-1"
		>
			{options.map(([option, text, isDisabled]) => (
				<button
					key={String(option)}
					type="button"
					role="radio"
					aria-checked={value === option}
					disabled={isDisabled}
					className="h-9 flex-1 rounded-[5px] px-3 text-[14.5px] font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-checked:bg-card aria-checked:text-foreground"
					onClick={() => onChange(option)}
				>
					{text}
				</button>
			))}
		</div>
	);
}

/**
 * Keeps each entry of a list on the same key while the list changes, so entries animate in and
 * out instead of the whole list redrawing.
 */
export function useListKeys(items: readonly unknown[]): string[] {
	const last = useRef<{ json: string; key: string }[]>([]);

	return useMemo(() => {
		last.current = matchKeys(last.current, items, () => crypto.randomUUID());

		return last.current.map(entry => entry.key);
	}, [items]);
}

/**
 * A list whose entries animate in, and out when removed. Removing waits for the animation, then
 * calls onRemoved with the entry's position at that time.
 */
export function AnimatedList({
	items,
	className,
	onRemoved,
	children
}: {
	readonly items: readonly unknown[];
	readonly className?: string;
	readonly onRemoved: (index: number) => void;
	readonly children: (index: number, remove: () => void) => ReactNode;
}) {
	const keys = useListKeys(items);
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	// Entries there from the start only fade in; one added later unfolds, so what's below slides
	// down instead of jumping.
	const [initial] = useState(() => new Set(keys));

	return (
		<div className={cn("flex flex-col", className)}>
			{items.map((_, index) => {
				const key = keys[index]!;

				return (
					<LeavingRow
						key={key}
						isNew={!initial.has(key)}
						isLeaving={leaving.has(key)}
						onGone={() => {
							setLeaving(
								current =>
									new Set([...current].filter(entry => entry !== key))
							);
							onRemoved(keys.indexOf(key));
						}}
					>
						{children(index, () =>
							setLeaving(current => new Set(current).add(key))
						)}
					</LeavingRow>
				);
			})}
		</div>
	);
}

/** The value inside a condition or repeat, and the path to it. */
export function innerPath(template: unknown, path: TemplatePath): TemplatePath {
	const value = getAt(template, path);
	const kind = logicKind(value);

	return kind === "condition"
		? [...path, "$then"]
		: kind === "loop"
			? [...path, "$template"]
			: path;
}

/** The value at a path, looking through a condition or repeat. */
export function innerValue(template: unknown, path: TemplatePath): unknown {
	return getAt(template, innerPath(template, path));
}

/** A repeat's name for each item that no repeat around it already uses. */
function freeAlias(variables: ResponseVariableDefinitions): string {
	let alias = "item";

	for (let index = 2; Object.keys(variables).some(name => name.startsWith(`${alias}.`)); index++)
		alias = `item${index}`;

	return alias;
}

/**
 * Renames a repeat's item in everything it repeats, such as `${item.name}` to `${role.name}`.
 * Quoted text in conditions stays as it is, and a repeat inside that reuses the name keeps its own.
 */
export function renameAlias(value: unknown, from: string, to: string, key = ""): unknown {
	const renameTokens = (source: string) =>
		source.replace(
			/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g,
			token => (token.startsWith(`${from}.`) ? to + token.slice(from.length) : token)
		);

	if (typeof value === "string") {
		if (key === "$if") return renameTokens(value);
		if (key === "$each")
			return value.startsWith(`${from}.`) ? to + value.slice(from.length) : value;

		return value.replace(/\$\{[^}]*\}/g, renameTokens);
	}
	if (Array.isArray(value)) return value.map(item => renameAlias(item, from, to));
	if (isObject(value))
		return Object.fromEntries(
			Object.entries(value).map(([name, item]) => [
				name,
				name === "$template" && value.$as === from
					? item
					: renameAlias(item, from, to, name)
			])
		);

	return value;
}

/**
 * When a part shows: always, only when a condition holds, or once for each item in a list.
 */
export function LogicControls({
	context,
	path,
	noun = "it",
	isDetailsOnly = false
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	/** What the part is called in the hints, such as "this button". */
	readonly noun?: string;
	/** Hides the Always / Only when / Once per item choice, for a list that must stay a repeat. */
	readonly isDetailsOnly?: boolean;
}) {
	const { template, onChange } = context;
	const value = getAt(template, path);
	const kind = logicKind(value);
	const mode = kind === "condition" ? "condition" : kind === "loop" ? "loop" : "always";
	const shown = useContext(ShownProblem);
	const inner = innerValue(template, path);
	const outer = variablesInScope(template, context.variables, path);
	const collections = listsInScope(template, context.variables, path);
	const canRepeat = mode === "loop" || collections.length > 0;
	const set = (next: unknown, group?: string) =>
		onChange(setAt(template, path, next) as Template, group);

	return (
		<div className="flex flex-col gap-3">
			{isDetailsOnly ? null : (
				<Segments
					label="When it shows"
					value={mode}
					options={[
						["always", "Always"],
						["condition", "Only when…"],
						["loop", "Once per list item", !canRepeat]
					]}
					onChange={next => {
						if (next === "always") set(structuredClone(inner));
						else if (next === "condition")
							set({ $if: "", $then: structuredClone(inner) });
						else
							set({
								$each: collections[0] ?? "",
								$as: freeAlias(outer),
								$template: structuredClone(inner)
							});
					}}
				/>
			)}
			<Reveal isOpen={isObject(value) && mode === "condition"} gap={12}>
				{isObject(value) && mode === "condition" ? (
					<div className="grid gap-3">
						{typeof value.$if === "string" ? (
							<ExpressionField
								hasVariableMenu={false}
								label="Shows when"
								value={value.$if}
								error={
									shown && isWithin(shown.path, [...path, "$if"])
										? shown.message
										: undefined
								}
								placeholder="target_id != executor_id"
								variables={outer}
								onChange={next =>
									set(
										{ ...value, $if: next },
										JSON.stringify([...path, "$if"])
									)
								}
							/>
						) : (
							<span className="text-[14.5px] text-muted-foreground">
								The condition is written in Raw.
							</span>
						)}
						<span className="text-[14px] text-muted-foreground">
							A variable on its own checks that it has a value. Compare with
							==, !=, &gt;, or &lt;, and join checks with &amp;&amp; or ||.
						</span>
						<label className="flex items-center justify-between gap-4">
							<span className="grid gap-0.5">
								<span className="text-[15px] font-medium">
									Show a different version otherwise
								</span>
								<span className="text-[14px] text-muted-foreground">
									Shown when the condition doesn't hold. It starts as a
									copy of {noun} that you change separately.
								</span>
							</span>
							<Switch
								checked={Object.hasOwn(value, "$else")}
								onCheckedChange={checked => {
									const next = { ...value };

									if (checked) next.$else = structuredClone(value.$then);
									else delete next.$else;
									set(next);
								}}
							/>
						</label>
					</div>
				) : null}
			</Reveal>
			<Reveal isOpen={isObject(value) && mode === "loop"} gap={12}>
				{isObject(value) && mode === "loop" ? (
					<div className="grid gap-3 sm:grid-cols-2">
						<label className="grid gap-1.5">
							<span className="text-[14.5px] font-medium">List</span>
							<Select
								label="List"
								className="w-full"
								value={String(value.$each ?? "")}
								options={collections.map(name => ({
									value: name,
									label: name
								}))}
								onChange={next => set({ ...value, $each: next })}
							/>
						</label>
						<label className="grid gap-1.5">
							<span className="text-[14.5px] font-medium">
								Name for each item
							</span>
							<input
								type="text"
								value={String(value.$as ?? "")}
								spellCheck={false}
								className={cn(TEXT_INPUT, "font-mono")}
								onChange={event => {
									const to = event.target.value.replace(/[^\w]/g, "");

									set(
										{
											...value,
											$as: to,
											$template: /^[A-Za-z_]\w*$/.test(to)
												? renameAlias(
														value.$template,
														String(value.$as),
														to
													)
												: value.$template
										},
										JSON.stringify([...path, "$as"])
									);
								}}
							/>
						</label>
						{typeof value.$template === "string" ? (
							<label className="grid gap-1.5 sm:col-span-2">
								<span className="text-[14.5px] font-medium">
									Between items
								</span>
								<Select
									label="Between items"
									className="w-full"
									value={String(value.$separator ?? "")}
									options={[
										{ value: "\n", label: "A new line" },
										{ value: ", ", label: "A comma" },
										{ value: " ", label: "A space" },
										{ value: "", label: "Nothing" }
									]}
									onChange={next => set({ ...value, $separator: next })}
								/>
							</label>
						) : null}
						<span className="text-[14px] text-muted-foreground sm:col-span-2">
							Use{" "}
							<code className="font-mono text-lilac">
								{`\${${String(value.$as)}.…}`}
							</code>{" "}
							in {noun} for each item's details.
						</span>
					</div>
				) : null}
			</Reveal>
		</div>
	);
}

/**
 * A part that may only show sometimes or repeat for each item: draws a labelled frame around it
 * when it does, with its "Otherwise" version under it.
 */
export function LogicEntry({
	context,
	path,
	noun,
	children
}: {
	readonly context: CanvasContext;
	readonly path: TemplatePath;
	readonly noun: string;
	/** Draws the part itself at the path given. */
	readonly children: (path: TemplatePath) => ReactNode;
}) {
	const value = getAt(context.template, path);
	const kind = logicKind(value);
	const isLogic = isObject(value) && (kind === "condition" || kind === "loop");
	const isCondition = kind === "condition";
	const hasElse = isLogic && isCondition && Object.hasOwn(value, "$else");
	const summary = !isLogic
		? ""
		: isCondition
			? typeof value.$if === "string" && value.$if
				? value.$if
				: "Choose when"
			: `${String(value.$each || "a list")} as ${String(value.$as)}`;

	// The part keeps its place in the tree either way, so wrapping it in a condition doesn't
	// rebuild it and close what's open; the frame and its header fold in and out around it.
	return (
		<div
			className={cn(
				"grid grid-cols-[minmax(0,1fr)] rounded-[6px] border border-dashed transition-[border-color,padding] duration-200 ease-out-quint",
				isLogic ? "border-white/15 px-1.5 pb-1.5" : "border-transparent p-0"
			)}
		>
			<Reveal isOpen={isLogic}>
				<div className="flex items-center gap-1.5 pt-1 pb-1.5 text-[13px]">
					{isCondition ? (
						<GitBranch
							aria-hidden="true"
							className="size-3.5 shrink-0 text-[#c9cdfb]"
						/>
					) : (
						<Repeat
							aria-hidden="true"
							className="size-3.5 shrink-0 text-[#c9cdfb]"
						/>
					)}
					<span className={cn("min-w-0 truncate", DISCORD.muted)}>
						{isCondition ? "Only when " : "Once for each item in "}
						<code className="font-mono text-[#dbdee1]">{summary}</code>
					</span>
					<span className="ml-auto">
						<PartSettings
							label={
								isCondition ? "Change when it shows" : "Change the repeat"
							}
							title={isCondition ? "When it shows" : "Repeat"}
							owns={problem => isLogicProblem(problem, path)}
						>
							<LogicControls context={context} path={path} noun={noun} />
						</PartSettings>
					</span>
				</div>
			</Reveal>
			<Fragment key="part">
				{children(isLogic ? [...path, isCondition ? "$then" : "$template"] : path)}
			</Fragment>
			<Reveal isOpen={hasElse}>
				<span className={cn("block px-1 pt-1.5 pb-1 text-[13px]", DISCORD.muted)}>
					Otherwise
				</span>
				{hasElse ? children([...path, "$else"]) : null}
			</Reveal>
		</div>
	);
}

/**
 * Content that folds open and closed by its height. While closing it keeps showing what it last
 * showed, so it doesn't empty out before it's gone. It only clips while it moves, so focus rings
 * and suggestion lists show once it's open.
 */
export function Reveal({
	isOpen,
	gap = 0,
	children
}: {
	readonly isOpen: boolean;
	/**
	 * The gap of the flex column it sits in, in pixels, taken back while folded so no empty space
	 * is left. Only works in a flex column: a grid keeps the gap whatever the margin.
	 */
	readonly gap?: number;
	readonly children: ReactNode;
}) {
	const last = useRef(children);
	const [isSettled, setSettled] = useState(isOpen);
	const [wasOpen, setWasOpen] = useState(isOpen);

	if (isOpen) last.current = children;
	if (wasOpen !== isOpen) {
		setWasOpen(isOpen);
		setSettled(false);
	}

	return (
		<div
			inert={!isOpen}
			style={{ marginTop: isOpen ? 0 : -gap }}
			className={cn(
				"grid grid-cols-[minmax(0,1fr)] transition-[grid-template-rows,opacity,margin-top] duration-200 ease-out-quint",
				isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
			)}
			onTransitionEnd={event => {
				if (
					event.target === event.currentTarget &&
					event.propertyName === "grid-template-rows"
				)
					setSettled(true);
			}}
		>
			<div className={cn("min-h-0", !(isOpen && isSettled) && "overflow-hidden")}>
				{isOpen ? children : last.current}
			</div>
		</div>
	);
}

/**
 * Which version of a part its settings edit: the one shown when its condition holds, or its
 * "Otherwise" version. The picker only shows when there's an "Otherwise" version.
 */
export function useVersion(template: unknown, path: TemplatePath, gap = 0) {
	const [version, setVersion] = useState<"then" | "else">("then");
	const value = getAt(template, path);
	const hasElse =
		logicKind(value) === "condition" && isObject(value) && Object.hasOwn(value, "$else");
	const [hadElse, setHadElse] = useState(hasElse);
	const current = hasElse ? version : "then";

	// Turning the "Otherwise" version on goes straight to it, since that's what gets edited next.
	if (hadElse !== hasElse) {
		setHadElse(hasElse);
		setVersion(hasElse ? "else" : "then");
	}

	return {
		path: current === "else" ? [...path, "$else"] : innerPath(template, path),
		picker: (
			<Reveal isOpen={hasElse} gap={gap}>
				{hasElse ? (
					<div className="grid gap-2 rounded-[8px] border border-white/[0.08] bg-card/60 p-3">
						<span className="text-[15px] font-medium">
							Version you're editing
						</span>
						<Segments
							label="Version you're editing"
							value={current}
							options={[
								["then", "When it holds"],
								["else", "Otherwise"]
							]}
							onChange={setVersion}
						/>
						<span className="text-[14px] text-muted-foreground">
							{current === "else"
								? "The settings below change what shows when the condition doesn't hold."
								: "The settings below change what shows when the condition holds."}
						</span>
					</div>
				) : null}
			</Reveal>
		)
	};
}

/**
 * A titled section that folds open and closed, for settings most people don't need.
 */
export function Disclosure({
	title,
	defaultOpen = false,
	children
}: {
	readonly title: string;
	readonly defaultOpen?: boolean;
	readonly children: ReactNode;
}) {
	const [isOpen, setOpen] = useState(defaultOpen);

	return (
		<div className="grid">
			<button
				type="button"
				aria-expanded={isOpen}
				className="flex w-fit items-center gap-1.5 rounded-[4px] text-[14.5px] text-muted-foreground transition-colors hover:text-foreground"
				onClick={() => setOpen(!isOpen)}
			>
				<ChevronRight
					aria-hidden="true"
					className={cn(
						"size-4 transition-transform duration-200 ease-out-quint",
						isOpen && "rotate-90"
					)}
				/>
				{title}
			</button>
			<Reveal isOpen={isOpen}>
				<div className="pt-3">{children}</div>
			</Reveal>
		</div>
	);
}
