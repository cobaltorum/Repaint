import type { CustomCommandArgumentType, CustomCommandStepType } from "@repaint/config";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import {
	Braces,
	CalendarClock,
	Eraser,
	FilePen,
	GitBranch,
	Gavel,
	History,
	Hourglass,
	Inbox,
	MailPlus,
	MessageSquare,
	MessageSquareDashed,
	MousePointerClick,
	OctagonX,
	Pencil,
	PenLine,
	Pin,
	Repeat,
	RefreshCw,
	Save,
	Search,
	Send,
	Split,
	Square,
	Timer,
	Trash2,
	Trophy,
	UserMinus,
	UserPlus,
	UserSearch,
	Variable,
	type LucideIcon
} from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";

import { insertText, useSuggest } from "@/components/message-editor/Suggest";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/Popover";
import {
	Select as SelectRoot,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue
} from "@/components/ui/Select";
import { cn } from "@/lib/Utils";

/**
 * A JSON object as the editor handles it: a step, an argument, or part of one.
 */
export type DraftObject = Record<string, unknown>;

/**
 * Whether a value is a JSON object.
 */
export function isObject(value: unknown): value is DraftObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Problems keyed by their path within the command, joined with dots.
 */
export type IssueMap = ReadonlyMap<string, string>;

/**
 * The look of the editor's text boxes: one for prose, one for names and code, one for numbers.
 */
export const TEXT_INPUT =
	"h-10 w-full rounded-[5px] bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring aria-invalid:ring-2 aria-invalid:ring-destructive";
export const CODE_INPUT = cn(TEXT_INPUT, "font-mono text-[14.5px]");
export const NUMBER_INPUT = cn(TEXT_INPUT, "w-24 tabular-nums");

/**
 * Groups related settings into one box, with a hairline between them.
 */
export function SettingsCard({ children }: { readonly children: ReactNode }) {
	return (
		<div className="divide-y divide-white/[0.06] rounded-[8px] bg-card px-4 [&>*]:py-3.5">
			{children}
		</div>
	);
}

/**
 * Properties of one labelled setting.
 */
interface SettingProps {
	readonly label: string;
	readonly description?: ReactNode;
	/** A problem with the current value. */
	readonly issue?: string;
	readonly children: ReactNode;
}

/**
 * A setting whose compact control, such as a switch or a menu, sits at the end of its row.
 */
export function InlineSetting({ label, description, issue, children }: SettingProps) {
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
			<div className="grid min-w-0 flex-1 basis-48 gap-0.5">
				<span className="text-[16px] font-semibold">{label}</span>
				{description ? (
					<span className="text-[15px] text-muted-foreground">{description}</span>
				) : null}
				{issue ? <Issue>{issue}</Issue> : null}
			</div>
			<div className="flex shrink-0 items-center gap-2">{children}</div>
		</div>
	);
}

/**
 * A setting whose control needs the full width, such as text or an expression, under its name.
 */
export function StackedSetting({ label, description, issue, children }: SettingProps) {
	return (
		<div className="grid gap-2">
			<div className="grid gap-0.5">
				<span className="text-[16px] font-semibold">{label}</span>
				{description ? (
					<span className="text-[15px] text-muted-foreground">{description}</span>
				) : null}
			</div>
			{children}
			{issue ? <Issue>{issue}</Issue> : null}
		</div>
	);
}

/**
 * A problem with a value, in red.
 */
export function Issue({ id, children }: { readonly id?: string; readonly children: ReactNode }) {
	return (
		<span id={id} role="alert" className="text-[15px] text-destructive animate-in fade-in">
			{children}
		</span>
	);
}

/**
 * A menu of choices, labelled for screen readers.
 */
export function Select({
	label,
	value,
	options,
	className,
	onChange
}: {
	readonly label: string;
	readonly value: string;
	readonly options: readonly {
		readonly value: string;
		readonly label: string;
		readonly disabled?: boolean;
	}[];
	readonly className?: string;
	readonly onChange: (value: string) => void;
}) {
	// Radix doesn't allow an empty value, so "none" stands in for it.
	const NONE = "__none";

	return (
		<SelectRoot
			value={value === "" ? NONE : value}
			onValueChange={next => onChange(next === NONE ? "" : next)}
		>
			<SelectTrigger
				aria-label={label}
				className={cn(
					"h-10! min-w-40 rounded-[5px] border-0 bg-secondary text-[15.5px] dark:bg-secondary dark:hover:bg-control-hover",
					className
				)}
			>
				<SelectValue placeholder="Choose…" />
			</SelectTrigger>
			<SelectContent>
				{options.map(option => (
					<SelectItem
						key={option.value}
						value={option.value === "" ? NONE : option.value}
						disabled={option.disabled}
						className="text-[15.5px]"
					>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</SelectRoot>
	);
}

/**
 * The step types in the add menu's order, grouped, with what each does.
 */
export const StepTypes: readonly {
	readonly group: string;
	readonly types: readonly {
		readonly type: CustomCommandStepType;
		readonly label: string;
		readonly description: string;
	}[];
}[] = [
	{
		group: "Messages",
		types: [
			{ type: "Reply", label: "Reply", description: "Answer the member who ran it." },
			{ type: "SendMessage", label: "Send message", description: "Post in a channel." },
			{
				type: "DirectMessage",
				label: "Direct message",
				description: "Message a member privately."
			},
			{
				type: "EditMessage",
				label: "Edit message",
				description: "Change a message Repaint sent."
			},
			{
				type: "ManageMessage",
				label: "Delete or pin message",
				description: "Delete, pin, or unpin a message."
			},
			{ type: "Fail", label: "Fail", description: "Reply with an error and stop." }
		]
	},
	{
		group: "Interaction",
		types: [
			{
				type: "Prompt",
				label: "Prompt",
				description: "Ask with buttons, a menu, or forms."
			},
			{ type: "Wait", label: "Wait", description: "Pause for a few seconds." },
			{ type: "Schedule", label: "Schedule", description: "Run steps later." }
		]
	},
	{
		group: "Logic",
		types: [
			{ type: "If", label: "If", description: "Run steps only when a condition holds." },
			{ type: "Switch", label: "Switch", description: "Pick steps by a value." },
			{
				type: "ForEach",
				label: "For each",
				description: "Repeat steps for each item of a list."
			},
			{
				type: "Repeat",
				label: "Repeat",
				description: "Repeat steps while a condition holds."
			},
			{
				type: "SetVariable",
				label: "Set variable",
				description: "Store a computed value."
			},
			{ type: "Stop", label: "Stop", description: "End the command here." }
		]
	},
	{
		group: "Data",
		types: [
			{
				type: "GetMember",
				label: "Get member",
				description: "Look up a member's details."
			},
			{
				type: "GetInfractions",
				label: "Get infractions",
				description: "Read a member's recent cases."
			},
			{
				type: "Lookup",
				label: "Look up",
				description: "Find an entry in a table."
			},
			{
				type: "Remember",
				label: "Remember",
				description: "Store a value for later runs."
			},
			{ type: "Recall", label: "Recall", description: "Read a stored value." },
			{ type: "Forget", label: "Forget", description: "Remove a stored value." },
			{
				type: "Leaderboard",
				label: "Leaderboard",
				description: "Rank members by a stored number."
			}
		]
	},
	{
		group: "Moderation",
		types: [
			{ type: "Punish", label: "Punish", description: "Warn, mute, kick, or ban." },
			{
				type: "Timeout",
				label: "Timeout",
				description: "Time out without an infraction."
			},
			{
				type: "UpdateInfraction",
				label: "Update infraction",
				description: "Change a case's reason or expiration."
			},
			{
				type: "DeleteInfraction",
				label: "Delete infraction",
				description: "Remove a case."
			},
			{ type: "AddRoles", label: "Add roles", description: "Give a member roles." },
			{ type: "RemoveRoles", label: "Remove roles", description: "Take roles away." },
			{
				type: "SetNickname",
				label: "Set nickname",
				description: "Change or reset a nickname."
			}
		]
	}
];

/**
 * A step type's readable name.
 */
export function stepLabel(type: string): string {
	for (const group of StepTypes)
		for (const entry of group.types) if (entry.type === type) return entry.label;

	return type;
}

/**
 * Each step type's icon.
 */
export const StepIcons: Readonly<Record<CustomCommandStepType, LucideIcon>> = {
	Reply: MessageSquare,
	SendMessage: Send,
	DirectMessage: MailPlus,
	EditMessage: PenLine,
	ManageMessage: Pin,
	Fail: OctagonX,
	Stop: Square,
	Prompt: MousePointerClick,
	Wait: Hourglass,
	Schedule: CalendarClock,
	SetVariable: Variable,
	If: GitBranch,
	Switch: Split,
	ForEach: Repeat,
	Repeat: RefreshCw,
	Leaderboard: Trophy,
	GetMember: UserSearch,
	GetInfractions: History,
	Lookup: Search,
	Remember: Save,
	Recall: Inbox,
	Forget: Eraser,
	Punish: Gavel,
	Timeout: Timer,
	UpdateInfraction: FilePen,
	DeleteInfraction: MessageSquareDashed,
	AddRoles: UserPlus,
	RemoveRoles: UserMinus,
	SetNickname: Pencil
};

/**
 * Readable names for argument types.
 */
export const ArgumentTypeLabels: Readonly<Record<CustomCommandArgumentType, string>> = {
	string: "Word",
	text: "Rest of message",
	integer: "Whole number",
	number: "Number",
	boolean: "Yes or no",
	user: "User",
	member: "Member",
	channel: "Channel",
	role: "Role",
	duration: "Duration",
	choice: "Choice"
};

/**
 * Where a variable comes from, for grouping the variable menu.
 */
function variableGroup(name: string): string {
	if (name.startsWith("args.")) return "Arguments";
	if (name.startsWith("vars.")) return "Variables";
	if (name.startsWith("steps.")) return "Step results";
	if (name.startsWith("executor_")) return "Member running it";
	if (name.startsWith("channel_") || name === "command_name") return "Command";

	return "Server and bot";
}

/**
 * A { } button that opens a searchable menu of the variables available, and inserts the chosen one.
 */
export function VariableMenu({
	variables,
	triggerClassName,
	onInsert
}: {
	readonly variables: ResponseVariableDefinitions;
	/** Replaces the { } button's size and colours, such as for a smaller one on the message canvas. */
	readonly triggerClassName?: string;
	readonly onInsert: (name: string) => void;
}) {
	const [isOpen, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();

	const groups = useMemo(() => {
		const result = new Map<string, [string, string][]>();

		for (const [name, definition] of Object.entries(variables)) {
			if (definition.type === "collection") continue;
			if (query && !name.toLowerCase().includes(query)) continue;

			const group = variableGroup(name);

			result.set(group, [...(result.get(group) ?? []), [name, definition.description]]);
		}

		return [...result];
	}, [variables, query]);

	return (
		<Popover
			open={isOpen}
			onOpenChange={next => {
				setOpen(next);
				setSearch("");
			}}
		>
			<PopoverTrigger asChild>
				<button
					type="button"
					aria-label="Insert a variable"
					className={cn(
						"grid size-10 shrink-0 place-items-center rounded-[5px] bg-secondary text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground data-[state=open]:bg-control-hover data-[state=open]:text-foreground",
						triggerClassName
					)}
				>
					<Braces aria-hidden="true" className="size-4" />
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={6}
				collisionPadding={8}
				aria-label="Variables"
				className="flex max-h-[min(380px,var(--radix-popover-content-available-height))] w-[min(380px,calc(100vw-32px))] flex-col rounded-[6px] border-0 bg-secondary p-2 shadow-[0_12px_32px_rgb(0_0_0/0.5)]"
			>
				<input
					type="search"
					aria-label="Search variables"
					placeholder="Search variables"
					autoComplete="off"
					spellCheck={false}
					value={search}
					className="mb-1.5 h-10 w-full shrink-0 rounded-[5px] bg-card px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
					onChange={event => setSearch(event.target.value)}
				/>
				<div className="min-h-0 overflow-y-auto overscroll-contain">
					{groups.map(([group, entries]) => (
						<div key={group} role="group" aria-label={group} className="mb-1">
							<p className="px-2.5 pt-2 pb-1 text-sm font-semibold text-muted-foreground">
								{group}
							</p>
							{entries.map(([name, description]) => (
								<button
									key={name}
									type="button"
									className="grid w-full gap-0.5 rounded-[4px] px-2.5 py-2 text-left hover:bg-control-hover focus-visible:bg-control-hover focus-visible:outline-none"
									onClick={() => {
										onInsert(name);
										setOpen(false);
									}}
								>
									<code className="font-mono text-[14px] break-all text-lilac">
										{name}
									</code>
									<span className="text-sm text-muted-foreground">
										{description}
									</span>
								</button>
							))}
						</div>
					))}
					{!groups.length ? (
						<p className="px-2.5 py-2 text-[15px] text-muted-foreground">
							No matching variables
						</p>
					) : null}
				</div>
			</PopoverContent>
		</Popover>
	);
}

/**
 * Properties shared by the expression and text fields.
 */
interface CodeFieldProps {
	readonly label: string;
	readonly value: string;
	/** The variables available where the field is used. */
	readonly variables: ResponseVariableDefinitions;
	readonly error?: string;
	readonly placeholder?: string;
	/** Several lines, for a message's text. */
	readonly multiline?: boolean;
	/** Shows the { } menu of variables; off where they're listed elsewhere, as in the message editor. */
	readonly hasVariableMenu?: boolean;
	readonly onChange: (value: string) => void;
}

/**
 * Edits an expression, such as `steps.history.count >= 3`, inserting variables by name.
 */
export function ExpressionField(props: CodeFieldProps) {
	return <CodeField {...props} isCode format={name => name} />;
}

/**
 * Edits text with `${variable}` placeholders, such as a reason or a message.
 */
export function TemplateTextField(props: CodeFieldProps) {
	return <CodeField {...props} isCode={false} format={name => `\${${name}}`} />;
}

/**
 * A text box with a variable menu that inserts at the cursor.
 */
function CodeField({
	label,
	value,
	variables,
	error,
	placeholder,
	multiline = false,
	hasVariableMenu = true,
	isCode,
	format,
	onChange
}: CodeFieldProps & {
	readonly isCode: boolean;
	/** How an inserted variable is written. */
	readonly format: (name: string) => string;
}) {
	const id = useId();
	const input = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
	const suggest = useSuggest({
		input,
		value,
		source: { mode: isCode ? "expression" : "template", variables },
		onChange
	});
	const shared = {
		...suggest.fieldProps,
		"aria-label": label,
		"aria-invalid": error ? true : undefined,
		"aria-describedby": error ? `${id}-error` : undefined,
		autoComplete: "off",
		spellCheck: !isCode && multiline,
		placeholder,
		value,
		onChange: (event: { target: { value: string } }) => onChange(event.target.value)
	};

	const insert = (name: string) => {
		const element = input.current;
		const text = format(name);
		const start = element?.selectionStart ?? value.length;
		const end = element?.selectionEnd ?? value.length;

		insertText(element, start, end, text, onChange);
	};

	return (
		<div className="grid gap-1.5">
			<div className="flex items-start gap-2">
				<div className="relative min-w-0 flex-1">
					{multiline ? (
						<textarea
							ref={input}
							rows={3}
							className={cn(
								isCode ? CODE_INPUT : TEXT_INPUT,
								"field-sizing-content min-h-24 resize-none py-2.5 leading-normal"
							)}
							{...shared}
						/>
					) : (
						<input
							ref={input}
							type="text"
							className={isCode ? CODE_INPUT : TEXT_INPUT}
							{...shared}
						/>
					)}
					{suggest.list}
				</div>
				{hasVariableMenu ? (
					<VariableMenu variables={variables} onInsert={insert} />
				) : null}
			</div>
			{error ? <Issue id={`${id}-error`}>{error}</Issue> : null}
		</div>
	);
}

/**
 * Picks the user or channel a step acts on: one of the variables that hold one, or a typed ID or
 * expression.
 */
export function ReferenceField({
	label,
	kind,
	value,
	variables,
	error,
	onChange
}: {
	readonly label: string;
	readonly kind: "user" | "channel";
	/** The expression. */
	readonly value: string;
	readonly variables: ResponseVariableDefinitions;
	readonly error?: string;
	readonly onChange: (value: string) => void;
}) {
	const candidates = useMemo(() => findReferences(kind, variables), [kind, variables]);
	const isCandidate = candidates.some(candidate => candidate.value === value);
	const [isCustom, setCustom] = useState(!isCandidate && value !== "");
	const literal = /^"(\d{17,20})"$/.exec(value)?.[1];
	const CUSTOM = "__custom";

	return (
		<div className="grid gap-2">
			<Select
				label={label}
				className="w-full"
				value={isCustom || !isCandidate ? CUSTOM : value}
				options={[
					...candidates,
					{
						value: CUSTOM,
						label:
							kind === "user"
								? "A user ID or expression…"
								: "A channel ID or expression…"
					}
				]}
				onChange={next => {
					setCustom(next === CUSTOM);
					if (next !== CUSTOM) onChange(next);
				}}
			/>
			{isCustom || !isCandidate ? (
				<ExpressionField
					label={`${label} ID or expression`}
					value={literal ?? value}
					variables={variables}
					placeholder={kind === "user" ? "123456789012345678" : "234567890123456789"}
					error={error}
					// A bare ID is stored as text, which is what the expression needs.
					onChange={next => onChange(/^\d{17,20}$/.test(next) ? `"${next}"` : next)}
				/>
			) : error ? (
				<Issue>{error}</Issue>
			) : null}
		</div>
	);
}

/**
 * The variables that hold a user's or a channel's ID.
 */
function findReferences(
	kind: "user" | "channel",
	variables: ResponseVariableDefinitions
): { value: string; label: string }[] {
	const result: { value: string; label: string }[] = [];

	if (kind === "user") result.push({ value: "executor_id", label: "The member running it" });
	else result.push({ value: "channel_id", label: "The channel it ran in" });

	for (const name of Object.keys(variables)) {
		if (!name.startsWith("args.") || name.split(".").length !== 2) continue;

		const mention = variables[`${name}.mention`];
		const isUser = Object.hasOwn(variables, `${name}.username`);
		const isChannel = String(mention?.example ?? "").startsWith("<#");

		if (kind === "user" ? isUser : isChannel)
			result.push({ value: name, label: `${name} · ${variables[name]!.description}` });
	}

	for (const name of Object.keys(variables))
		if (kind === "user" && /^steps\.[a-z0-9_]+\.member\.id$/.test(name))
			result.push({ value: name, label: `${name} · ${variables[name]!.description}` });

	return result;
}

/**
 * A small text button, such as "Add case".
 */
export function AddButton({
	children,
	disabled,
	onClick
}: {
	readonly children: ReactNode;
	readonly disabled?: boolean;
	readonly onClick: () => void;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			className="flex w-fit items-center gap-2 rounded-[5px] py-1 text-[15.5px] font-medium text-lilac underline-offset-4 hover:underline disabled:opacity-50 disabled:hover:no-underline"
			onClick={onClick}
		>
			{children}
		</button>
	);
}

/**
 * A small icon button that removes something, such as a case or a choice.
 */
export function RemoveButton({
	label,
	disabled,
	onClick
}: {
	readonly label: string;
	readonly disabled?: boolean;
	readonly onClick: () => void;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			disabled={disabled}
			className="grid size-10 shrink-0 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
			onClick={onClick}
		>
			<Trash2 aria-hidden="true" className="size-4" />
		</button>
	);
}
