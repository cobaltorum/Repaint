import type { CustomCommandStepType } from "@repaint/config";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import { ArrowDown, ArrowUp, Copy, EllipsisVertical, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import { cn } from "@/lib/Utils";
import {
	StepIcons,
	StepTypes,
	isObject,
	stepLabel,
	type DraftObject,
	type IssueMap
} from "./Fields";
import type { StepEdit } from "./StepPanel";
import {
	createStep,
	duplicateStep,
	findIssue,
	listBranches,
	matchKeys,
	updateBranch,
	type CommandPath
} from "./Steps";

export type { CommandPath };

/**
 * Finds the variables available at a step's position.
 */
export type ScopeResolver = (path: CommandPath) => ResponseVariableDefinitions;

/**
 * What every list in the flow shares.
 */
interface FlowContext {
	readonly scopeAt: ScopeResolver;
	readonly issues: IssueMap;
	readonly usedIds: ReadonlySet<string>;
	/** Opens a step in the side panel. */
	readonly onEdit: (edit: StepEdit) => void;
}

/**
 * A list of steps on a line of paint, in the order they run. Branches hang off their step on a
 * fainter line. A + between two steps inserts one there; the end of each list adds one.
 */
export function StepList({
	steps,
	path,
	isBranch = false,
	context,
	onChange
}: {
	readonly steps: readonly unknown[];
	/** The list's path in the command. */
	readonly path: CommandPath;
	readonly isBranch?: boolean;
	readonly context: FlowContext;
	readonly onChange: (steps: unknown[]) => void;
}) {
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const lastKeys = useRef<{ json: string; key: string }[]>([]);
	const keys = useMemo(
		() => (lastKeys.current = matchKeys(lastKeys.current, steps, () => crypto.randomUUID())),
		[steps]
	);
	// Steps there when the list first showed only fade in; one added later unfolds.
	const [initial] = useState(() => new Set(keys.map(entry => entry.key)));

	const insert = (index: number, type: CustomCommandStepType) =>
		context.onEdit({
			step: createStep(type, context.usedIds),
			isNew: true,
			variables: context.scopeAt([...path, index]),
			apply: step => onChange([...steps.slice(0, index), step, ...steps.slice(index)])
		});

	return (
		<ol className="relative grid">
			{/* The line of paint the steps hang on. */}
			<span
				aria-hidden="true"
				className={cn(
					"pointer-events-none absolute top-2 bottom-5 left-[15px] w-[3px] rounded-full",
					isBranch ? "bg-lilac/25" : "bg-lilac/55"
				)}
			/>
			{steps.map((step, index) => {
				const key = keys[index]!.key;

				return (
					<li key={key} className="relative">
						{index > 0 ? (
							<InsertPoint
								label={`Add a step before step ${index + 1}`}
								onPick={type => insert(index, type)}
							/>
						) : null}
						<StepNode
							step={isObject(step) ? step : {}}
							path={[...path, index]}
							isFirst={index === 0}
							isLast={index === steps.length - 1}
							isNew={!initial.has(key)}
							isLeaving={leaving.has(key)}
							context={context}
							onChange={next =>
								onChange(
									steps.map((entry, position) =>
										position === index ? next : entry
									)
								)
							}
							onMove={offset => {
								const next = [...steps];

								[next[index], next[index + offset]] = [
									next[index + offset],
									next[index]
								];
								onChange(next);
							}}
							onDuplicate={() =>
								onChange([
									...steps.slice(0, index + 1),
									duplicateStep(
										isObject(step) ? step : {},
										context.usedIds
									),
									...steps.slice(index + 1)
								])
							}
							onDelete={() => setLeaving(current => new Set(current).add(key))}
							onGone={() => {
								setLeaving(
									current =>
										new Set(
											[...current].filter(entry => entry !== key)
										)
								);
								onChange(steps.filter((_, position) => position !== index));
							}}
						/>
					</li>
				);
			})}
			<li className="relative pt-2">
				<AddStepMenu onPick={type => insert(steps.length, type)}>
					{isBranch ? (
						<button
							type="button"
							className="flex items-center gap-3 rounded-[6px] py-1.5 pr-3 text-[15px] font-medium text-muted-foreground transition-colors hover:text-foreground data-[state=open]:text-foreground"
						>
							<span className="relative grid size-[33px] place-items-center">
								<span className="grid size-6 place-items-center rounded-full bg-background ring-2 ring-lilac/40">
									<Plus
										aria-hidden="true"
										className="size-3.5 text-lilac"
									/>
								</span>
							</span>
							Add step
						</button>
					) : (
						<button
							type="button"
							className="flex w-full items-center gap-3 rounded-[8px] border-2 border-dashed border-white/[0.09] py-3 pr-4 pl-[3px] text-[15.5px] font-semibold text-muted-foreground transition-colors hover:border-lilac/40 hover:text-foreground data-[state=open]:border-lilac/40 data-[state=open]:text-foreground"
						>
							<span className="grid size-[27px] place-items-center rounded-full bg-lilac text-background">
								<Plus
									aria-hidden="true"
									className="size-4"
									strokeWidth={2.6}
								/>
							</span>
							Add step
						</button>
					)}
				</AddStepMenu>
			</li>
		</ol>
	);
}

/**
 * The hover target between two steps: a + on the line that opens the step menu.
 */
function InsertPoint({
	label,
	onPick
}: {
	readonly label: string;
	readonly onPick: (type: CustomCommandStepType) => void;
}) {
	return (
		<div className="group/insert relative h-3">
			<AddStepMenu onPick={onPick}>
				<button
					type="button"
					aria-label={label}
					className="absolute top-1/2 left-[6px] z-10 grid size-[21px] -translate-y-1/2 place-items-center rounded-full bg-lilac text-background opacity-0 transition-[opacity,scale] duration-150 group-hover/insert:opacity-100 hover:scale-110 focus-visible:opacity-100 data-[state=open]:opacity-100"
				>
					<Plus aria-hidden="true" className="size-3.5" strokeWidth={2.8} />
				</button>
			</AddStepMenu>
		</div>
	);
}

/**
 * The menu of step types, searchable and grouped.
 */
function AddStepMenu({
	children,
	onPick
}: {
	readonly children: ReactNode;
	readonly onPick: (type: CustomCommandStepType) => void;
}) {
	const [isOpen, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();
	const groups = StepTypes.map(group => ({
		...group,
		types: group.types.filter(entry =>
			`${entry.label} ${entry.description}`.toLowerCase().includes(query)
		)
	})).filter(group => group.types.length);

	return (
		<Popover
			open={isOpen}
			onOpenChange={next => {
				setOpen(next);
				setSearch("");
			}}
		>
			<PopoverTrigger asChild>{children}</PopoverTrigger>
			<PopoverContent
				align="start"
				sideOffset={6}
				collisionPadding={8}
				aria-label="Steps"
				className="flex max-h-[min(460px,var(--radix-popover-content-available-height))] w-[min(400px,calc(100vw-32px))] flex-col rounded-[6px] border-0 bg-secondary p-2 shadow-[0_12px_32px_rgb(0_0_0/0.5)]"
			>
				<input
					type="search"
					aria-label="Search steps"
					placeholder="Search steps"
					autoComplete="off"
					value={search}
					className="mb-1.5 h-10 w-full shrink-0 rounded-[5px] bg-card px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
					onChange={event => setSearch(event.target.value)}
				/>
				<div className="min-h-0 overflow-y-auto overscroll-contain">
					{groups.map(group => (
						<div
							key={group.group}
							role="group"
							aria-label={group.group}
							className="mb-1"
						>
							<p className="px-2.5 pt-2 pb-1 text-sm font-semibold text-muted-foreground">
								{group.group}
							</p>
							{group.types.map(entry => {
								const Icon = StepIcons[entry.type];

								return (
									<button
										key={entry.type}
										type="button"
										className="flex w-full items-center gap-3 rounded-[4px] px-2.5 py-2 text-left hover:bg-control-hover focus-visible:bg-control-hover focus-visible:outline-none"
										onClick={() => {
											setOpen(false);
											onPick(entry.type);
										}}
									>
										<Icon
											aria-hidden="true"
											className="size-[18px] shrink-0 text-lilac"
										/>
										<span className="grid min-w-0">
											<span className="text-[15.5px] font-medium">
												{entry.label}
											</span>
											<span className="text-sm text-muted-foreground">
												{entry.description}
											</span>
										</span>
									</button>
								);
							})}
						</div>
					))}
					{!groups.length ? (
						<p className="px-2.5 py-2 text-[15px] text-muted-foreground">
							No steps match “{search.trim()}”.
						</p>
					) : null}
				</div>
			</PopoverContent>
		</Popover>
	);
}

/**
 * One step: a dot on the line and a card that opens it, with its branches beneath.
 */
function StepNode({
	step,
	path,
	isFirst,
	isLast,
	isNew,
	isLeaving,
	context,
	onChange,
	onMove,
	onDuplicate,
	onDelete,
	onGone
}: {
	readonly step: DraftObject;
	readonly path: CommandPath;
	readonly isFirst: boolean;
	readonly isLast: boolean;
	readonly isNew: boolean;
	readonly isLeaving: boolean;
	readonly context: FlowContext;
	readonly onChange: (step: DraftObject) => void;
	readonly onMove: (offset: number) => void;
	readonly onDuplicate: () => void;
	readonly onDelete: () => void;
	readonly onGone: () => void;
}) {
	const type = String(step.type) as CustomCommandStepType;
	const Icon = StepIcons[type];
	const issue = findIssue(context.issues, path);
	const branches = listBranches(step);
	const label = stepLabel(type);
	const [isFolded, setFolded] = useState(isNew);

	useEffect(() => {
		if (!isFolded) return;

		// A frame folded first, so the browser has a height to unfold from.
		const frame = requestAnimationFrame(() => setFolded(false));

		return () => cancelAnimationFrame(frame);
	}, [isFolded]);

	return (
		<div
			inert={isLeaving}
			className={cn(
				"grid transition-[grid-template-rows,opacity] duration-200 ease-out-quint",
				!isNew && "animate-in fade-in slide-in-from-left-1",
				isLeaving || isFolded
					? "grid-rows-[0fr] opacity-0"
					: "grid-rows-[1fr] opacity-100"
			)}
			onTransitionEnd={event => {
				if (
					isLeaving &&
					event.target === event.currentTarget &&
					event.propertyName === "opacity"
				)
					onGone();
			}}
		>
			<div className="min-h-0 overflow-hidden">
				<div className="relative flex items-start gap-3 py-1">
					{/* The step's dot on the line. */}
					<span
						aria-hidden="true"
						className={cn(
							"relative z-[1] mt-[19px] ml-[8px] size-[17px] shrink-0 rounded-full border-[3px] bg-background",
							issue ? "border-destructive" : "border-lilac"
						)}
					/>
					<div
						data-path={path.join(".")}
						className={cn(
							"group/step flex min-w-0 flex-1 items-center gap-2 rounded-[8px] bg-card py-1 pr-1.5 pl-1 transition-colors hover:bg-secondary",
							issue && "ring-1 ring-destructive/60"
						)}
					>
						<button
							type="button"
							className="flex min-w-0 flex-1 items-center gap-3 rounded-[6px] px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
							onClick={() =>
								context.onEdit({
									step,
									isNew: false,
									variables: context.scopeAt(path),
									apply: onChange
								})
							}
						>
							<span className="grid size-9 shrink-0 place-items-center rounded-[7px] bg-primary/15 text-lilac">
								{Icon ? (
									<Icon aria-hidden="true" className="size-[18px]" />
								) : null}
							</span>
							<span className="grid min-w-0 flex-1 gap-0.5">
								<span className="flex items-baseline gap-2">
									<span className="text-[16.5px] font-semibold">
										{label}
									</span>
									{typeof step.id === "string" && step.id ? (
										<span className="truncate font-mono text-[13.5px] text-subtle">
											{step.id}
										</span>
									) : null}
								</span>
								<span
									className={cn(
										"truncate text-[15px] [&_code]:font-mono [&_code]:text-[14px] [&_code]:text-lilac",
										issue
											? "text-destructive"
											: "text-muted-foreground"
									)}
								>
									{issue ?? describeStep(step)}
								</span>
							</span>
						</button>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<button
									type="button"
									aria-label={`Options for this ${label.toLowerCase()} step`}
									className="grid size-9 shrink-0 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground data-[state=open]:bg-control-hover data-[state=open]:text-foreground"
								>
									<EllipsisVertical
										aria-hidden="true"
										className="size-[18px]"
									/>
								</button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
								sideOffset={6}
								className="min-w-44"
							>
								<DropdownMenuItem
									className="gap-2.5 py-2 text-[15.5px]"
									disabled={isFirst}
									onSelect={() => onMove(-1)}
								>
									<ArrowUp aria-hidden="true" />
									Move up
								</DropdownMenuItem>
								<DropdownMenuItem
									className="gap-2.5 py-2 text-[15.5px]"
									disabled={isLast}
									onSelect={() => onMove(1)}
								>
									<ArrowDown aria-hidden="true" />
									Move down
								</DropdownMenuItem>
								<DropdownMenuItem
									className="gap-2.5 py-2 text-[15.5px]"
									onSelect={onDuplicate}
								>
									<Copy aria-hidden="true" />
									Duplicate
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
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				</div>

				{branches.length ? (
					<div className="grid gap-1 pt-1 pb-2 pl-[40px]">
						{branches.map(branch => (
							<div key={branch.key.join(".")} className="grid gap-1">
								<p className="flex items-center gap-2 pt-1 text-[15px] font-semibold text-muted-foreground">
									<span
										aria-hidden="true"
										className="h-[3px] w-4 rounded-full bg-lilac/25"
									/>
									{branch.label}
								</p>
								<StepList
									isBranch
									steps={branch.steps}
									path={[...path, ...branch.key]}
									context={context}
									onChange={steps =>
										onChange(updateBranch(step, branch.key, steps))
									}
								/>
							</div>
						))}
					</div>
				) : null}
			</div>
		</div>
	);
}

/**
 * A step's settings in one line.
 */
function describeStep(step: DraftObject): ReactNode {
	const user = (value: unknown) => describeReference(String(value ?? ""));
	const code = (value: unknown, empty: string) => (value ? <code>{String(value)}</code> : empty);

	switch (step.type) {
		case "Reply":
		case "Fail":
			return describeTemplate(step.template);
		case "SendMessage":
			return `In ${user(step.channel)}: ${describeTemplate(step.template)}`;
		case "DirectMessage":
			return `To ${user(step.user)}: ${describeTemplate(step.template)}`;
		case "EditMessage":
			return <>Edits {code(step.message, "a message")}</>;
		case "ManageMessage":
			return (
				<>
					{String(step.action ?? "Delete")}s {code(step.message, "a message")}
				</>
			);
		case "Stop":
			return "Ends the command here.";
		case "Prompt": {
			const choices = Array.isArray(step.choices) ? (step.choices as DraftObject[]) : [];

			return `${describeTemplate(step.template)}, with ${choices.map(choice => String(choice.label)).join(", ")}`;
		}
		case "Wait":
			return `Waits ${Number(step.delay_ms ?? 0) / 1_000} seconds`;
		case "Schedule":
			return `Runs its steps after ${String(step.delay || "…")}`;
		case "SetVariable":
			return (
				<code>
					vars.{String(step.name)} = {String(step.value) || "…"}
				</code>
			);
		case "If":
			return code(step.condition, "No condition yet");
		case "Switch":
			return code(step.value, "No value yet");
		case "ForEach":
			return <>Repeats for each item of {code(step.list, "a list")}</>;
		case "Repeat":
			return <>Repeats while {code(step.condition, "a condition holds")}</>;
		case "Leaderboard":
			return `Ranks the top ${String(step.limit ?? 10)} by ${String(step.key || "…")}`;
		case "GetMember":
			return `Looks up ${user(step.user)}`;
		case "GetInfractions":
			return `Reads up to ${String(step.limit ?? 10)} infractions of ${user(step.user)}`;
		case "Lookup":
			return step.random
				? `Picks a random entry from ${String(step.table || "a table")}`
				: `Finds ${String(step.key || "…")} in ${String(step.table || "a table")}`;
		case "Remember":
			return step.operation === "add" ? (
				<>
					Adds {code(step.value, "a number")} to {String(step.key || "…")}
				</>
			) : (
				<>
					Stores {code(step.value, "a value")} as {String(step.key || "…")}
				</>
			);
		case "Recall":
			return `Reads the stored ${String(step.key || "…")}`;
		case "Forget":
			return `Removes the stored ${String(step.key || "…")}`;
		case "Punish": {
			const duration = String(step.duration ?? "").trim();

			return `${String(step.action)} ${user(step.user)}${duration ? ` for ${duration}` : ""}`;
		}
		case "Timeout": {
			const duration = String(step.duration ?? "").trim();

			return duration
				? `Times out ${user(step.user)} for ${duration}`
				: `Ends ${user(step.user)}'s timeout`;
		}
		case "UpdateInfraction":
			return <>Updates {code(step.infraction, "an infraction")}</>;
		case "DeleteInfraction":
			return <>Deletes {code(step.infraction, "an infraction")}</>;
		case "AddRoles":
		case "RemoveRoles": {
			const count = Array.isArray(step.roles) ? step.roles.length : 0;
			const roles = `${count} role${count === 1 ? "" : "s"}`;

			return step.type === "AddRoles"
				? `Gives ${roles} to ${user(step.user)}`
				: `Removes ${roles} from ${user(step.user)}`;
		}
		case "SetNickname":
			return step.nickname
				? `Renames ${user(step.user)} to ${String(step.nickname)}`
				: `Resets ${user(step.user)}'s nickname`;
		default:
			return "";
	}
}

/**
 * Who or where a reference points, in words.
 */
function describeReference(value: string): string {
	if (value === "executor_id") return "the member running it";
	if (value === "channel_id") return "this channel";

	return /^"(\d{17,20})"$/.exec(value)?.[1] ?? (value || "nobody yet");
}

/**
 * A message in one line: its first words, or what kind of message it is.
 */
export function describeTemplate(template: unknown): string {
	if (!isObject(template)) return "An empty message";

	const content = typeof template.content === "string" ? template.content.trim() : "";

	if (content) return content.length > 90 ? `${content.slice(0, 90)}…` : content;

	return Array.isArray(template.embeds) && template.embeds.length
		? "A message with an embed"
		: "An empty message";
}
