import {
	CASE_VARIABLE_DEFINITIONS,
	MEMBER_VARIABLE_DEFINITIONS,
	SIGNAL_VARIABLE_DEFINITIONS,
	type FlowStep
} from "@repaint/config/detection";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import {
	ArrowRightLeft,
	Ban,
	Bell,
	CircleSlash,
	CircleStop,
	FileText,
	GitBranch,
	Gavel,
	ListTree,
	MessageSquareX,
	Plus,
	Sparkles,
	SquareCheck,
	TriangleAlert,
	Variable,
	X,
	type LucideIcon
} from "lucide-react";
import { createContext, useContext, useState } from "react";
import { DelayInput } from "@/components/settings/Inputs";
import { Button } from "@/components/ui/Button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { undoKeys, useHistory } from "@/lib/History";
import { durationToMs, msToDuration } from "@/lib/Moderation";
import { useRowKeys } from "@/lib/Rows";
import { ExpressionField, Select } from "@/pages/commands/editor/Fields";
import { Labeled, TextInput } from "@/pages/moderation/Shared";
import { EditorDialog, ItemRow, Row } from "../Shared";
import { NumberRow } from "./Parts";

/**
 * Where a list of steps runs: as a signal arrives, at a level, or after a moderator's verdict.
 */
export type FlowPlace = "arrival" | "level" | "verdict";

/** A step, loosely, while it's edited. */
type Step = FlowStep & Record<string, unknown>;

/**
 * What every step list in a flow shares: the flows a Route can name, and the signals Ask Jev can.
 */
export const FlowStepsContext = createContext<{
	readonly flows: readonly { readonly id: string; readonly name: string }[];
	readonly signals: readonly { readonly id: string; readonly name: string }[];
}>({ flows: [], signals: [] });

/**
 * Every step type, in the order the add menu lists them, with where each may run.
 */
const STEP_TYPES: readonly {
	readonly type: FlowStep["type"];
	readonly label: string;
	readonly description: string;
	readonly icon: LucideIcon;
	readonly places: readonly FlowPlace[];
	readonly isEditable?: boolean;
}[] = [
	{
		type: "If",
		label: "If",
		description: "Runs one branch or the other.",
		icon: GitBranch,
		places: ["arrival", "level", "verdict"],
		isEditable: true
	},
	{
		type: "Switch",
		label: "Switch",
		description: "Runs the branch whose values match.",
		icon: ListTree,
		places: ["arrival", "level", "verdict"],
		isEditable: true
	},
	{
		type: "SetVariable",
		label: "Set a variable",
		description: "Keeps a value for later steps.",
		icon: Variable,
		places: ["arrival", "level", "verdict"],
		isEditable: true
	},
	{
		type: "Stop",
		label: "Stop",
		description: "Ends these steps.",
		icon: CircleStop,
		places: ["arrival", "level", "verdict"]
	},
	{
		type: "Ignore",
		label: "Ignore the signal",
		description: "The signal doesn't count in this flow.",
		icon: CircleSlash,
		places: ["arrival"]
	},
	{
		type: "Route",
		label: "Move to another flow",
		description: "Moves the signal, or the case, to another flow.",
		icon: ArrowRightLeft,
		places: ["arrival", "level"],
		isEditable: true
	},
	{
		type: "DeleteContent",
		label: "Delete the flagged messages",
		description: "Deletes the messages behind the case.",
		icon: MessageSquareX,
		places: ["level"]
	},
	{
		type: "Infraction",
		label: "Punish the member",
		description: "Warns, mutes, kicks or bans the member.",
		icon: Gavel,
		places: ["level"],
		isEditable: true
	},
	{
		type: "Notify",
		label: "Alert moderators",
		description: "Posts or updates the case's alert.",
		icon: Bell,
		places: ["level", "verdict"]
	},
	{
		type: "Log",
		label: "Log it",
		description: "Records the case in your logging channels.",
		icon: FileText,
		places: ["level", "verdict"]
	},
	{
		type: "AskJev",
		label: "Ask Jev",
		description: "Asks Jev one custom signal about the case's messages, once a case.",
		icon: Sparkles,
		places: ["level"],
		isEditable: true
	},
	{
		type: "Escalate",
		label: "Escalate",
		description: "Waits for a moderator, marked and alerted afresh.",
		icon: TriangleAlert,
		places: ["level"]
	},
	{
		type: "Close",
		label: "Close the case",
		description: "Closes the case, doing nothing to the member.",
		icon: SquareCheck,
		places: ["level"]
	}
];

const infoOf = (type: string) => STEP_TYPES.find(entry => entry.type === type);

/**
 * A new step of a type, with the schema's defaults.
 */
function newStep(type: FlowStep["type"]): Step {
	switch (type) {
		case "If":
			// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
			return { type, condition: "", then: [], else: [] } as Step;
		case "Switch":
			return { type, value: "", cases: [{ values: [], steps: [] }], default: [] } as Step;
		case "SetVariable":
			return { type, name: "", value: "" } as Step;
		case "Route":
			return { type, flow: "" } as Step;
		case "Infraction":
			return { type, action: "Warn", duration: null, reason: null } as Step;
		case "AskJev":
			return { type, signal: "", messages: 10 } as Step;
		default:
			return { type } as Step;
	}
}

/**
 * The variables a list's expressions can read: the signal and member, and the case past arrival.
 */
function placeVariables(place: FlowPlace): ResponseVariableDefinitions {
	const arriving = { ...SIGNAL_VARIABLE_DEFINITIONS, ...MEMBER_VARIABLE_DEFINITIONS };

	return (
		place === "arrival" ? arriving : { ...arriving, ...CASE_VARIABLE_DEFINITIONS }
	) as ResponseVariableDefinitions;
}

/**
 * A list of a flow's steps in the order they run, with each branch beneath its step.
 */
export function FlowStepList({
	steps,
	place,
	isBranch = false,
	onChange
}: {
	readonly steps: readonly FlowStep[];
	readonly place: FlowPlace;
	/** Whether it's a branch of another step, which makes its add button smaller. */
	readonly isBranch?: boolean;
	readonly onChange: (steps: FlowStep[]) => void;
}) {
	const { flows, signals } = useContext(FlowStepsContext);
	const rows = useRowKeys(steps.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<{ readonly index: number; readonly step: Step } | null>(
		null
	);
	const replace = (index: number, step: FlowStep) =>
		onChange(steps.map((entry, position) => (position === index ? step : entry)));
	const types = STEP_TYPES.filter(entry => entry.places.includes(place));

	return (
		<div className="flex flex-col gap-2">
			{steps.map((step, index) => {
				const key = rows.keys[index]!;
				const info = infoOf(step.type);

				return (
					<div key={key} className="flex flex-col gap-2">
						<ItemRow
							icon={info?.icon ?? Ban}
							title={info?.label ?? "A step that can't be shown"}
							summary={describeStep(step as Step, flows, signals)}
							isNew={rows.isNew(key)}
							isLeaving={leaving === key}
							canEdit={Boolean(info?.isEditable)}
							onMoveUp={
								index > 0
									? () => {
											const next = [...steps];

											[next[index - 1], next[index]] = [
												next[index]!,
												next[index - 1]!
											];
											onChange(next);
										}
									: null
							}
							onEdit={() =>
								setEditing({ index, step: structuredClone(step) as Step })
							}
							onRemove={() => setLeaving(key)}
							onGone={() => {
								setLeaving(null);
								rows.remove(index);
								onChange(steps.filter((_, position) => position !== index));
							}}
						/>
						{leaving === key ? null : (
							<Branches
								step={step}
								place={place}
								onChange={next => replace(index, next)}
							/>
						)}
					</div>
				);
			})}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="secondary"
						className={
							isBranch
								? "h-9 w-fit gap-2 rounded-[6px] text-[14.5px]"
								: "w-fit gap-2 rounded-[6px]"
						}
						disabled={steps.length >= 100}
					>
						<Plus aria-hidden="true" className="size-4" />
						Add a step
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="min-w-64">
					{types.map(entry => (
						<DropdownMenuItem
							key={entry.type}
							className="gap-2.5 py-2 text-[15px]"
							onSelect={() => {
								const step = newStep(entry.type);

								if (entry.isEditable) setEditing({ index: -1, step });
								else {
									rows.add();
									onChange([...steps, step]);
								}
							}}
						>
							<entry.icon aria-hidden="true" className="size-4" />
							{entry.label}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<StepDialog
				open={editing !== null}
				onOpenChange={open => !open && setEditing(null)}
				step={editing?.step ?? null}
				isNew={editing?.index === -1}
				place={place}
				onSave={step => {
					if (!editing) return;
					if (editing.index === -1) {
						rows.add();
						onChange([...steps, step]);
					} else replace(editing.index, step);
				}}
			/>
		</div>
	);
}

/**
 * The branches under an If or Switch step, each a list of its own.
 */
function Branches({
	step,
	place,
	onChange
}: {
	readonly step: FlowStep;
	readonly place: FlowPlace;
	readonly onChange: (step: FlowStep) => void;
}) {
	const branches: {
		readonly label: string;
		readonly steps: readonly FlowStep[];
		readonly set: (steps: FlowStep[]) => FlowStep;
	}[] =
		step.type === "If"
			? [
					{
						label: "Then",
						steps: step.then,
						// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
						set: next => ({ ...step, then: next })
					},
					{
						label: "Otherwise",
						steps: step.else,
						set: next => ({ ...step, else: next })
					}
				]
			: step.type === "Switch"
				? [
						...step.cases.map((entry, index) => ({
							label: `When ${entry.values.map(String).join(", ") || "…"}`,
							steps: entry.steps,
							set: (next: FlowStep[]) => ({
								...step,
								cases: step.cases.map((other, position) =>
									position === index ? { ...other, steps: next } : other
								)
							})
						})),
						{
							label: "Otherwise",
							steps: step.default,
							set: next => ({ ...step, default: next })
						}
					]
				: [];

	if (!branches.length) return null;

	return (
		<div className="ml-5 grid gap-3 border-l-2 border-white/[0.08] pl-4">
			{branches.map(branch => (
				<div key={branch.label} className="grid gap-2">
					<span className="text-[14px] font-bold tracking-[0.05em] text-muted-foreground uppercase">
						{branch.label}
					</span>
					<FlowStepList
						steps={branch.steps}
						place={place}
						isBranch
						onChange={next => onChange(branch.set(next))}
					/>
				</div>
			))}
		</div>
	);
}

/**
 * What a step does, in a line.
 */
function describeStep(
	step: Step,
	flows: readonly { readonly id: string; readonly name: string }[],
	signals: readonly { readonly id: string; readonly name: string }[]
): string {
	switch (step.type) {
		case "If":
			return `When ${step.condition}`;
		case "Switch":
			return `By ${step.value}`;
		case "SetVariable":
			return `${step.name} = ${step.value}`;
		case "Route":
			return `To ${flows.find(flow => flow.id === step.flow)?.name ?? "a flow that isn't there"}`;
		case "Infraction":
			return [
				step.action,
				step.duration && `for ${step.duration}`,
				step.reason && `"${step.reason}"`
			]
				.filter(Boolean)
				.join(" ");
		case "AskJev":
			return `About ${signals.find(signal => signal.id === step.signal)?.name ?? "a signal that isn't there"}, up to ${step.messages} messages`;
		default:
			return infoOf(step.type)?.description ?? "";
	}
}

/**
 * Sets up one step that has settings. Branch steps are set up in the list itself.
 */
function StepDialog({
	open,
	onOpenChange,
	step,
	isNew,
	place,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly step: Step | null;
	readonly isNew: boolean;
	readonly place: FlowPlace;
	readonly onSave: (step: FlowStep) => void;
}) {
	const { flows, signals } = useContext(FlowStepsContext);
	const history = useHistory<Step | null>(step);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(step);
			setError("");
		}
	}

	const shown = history.value ?? step;

	if (!shown) return null;

	const info = infoOf(shown.type)!;
	const variables = placeVariables(place);
	const set = (edit: Record<string, unknown>) => {
		history.set({ ...shown, ...edit } as Step);
		setError("");
	};
	const save = () => {
		const problem = findStepProblem(shown);

		if (problem) return setError(problem);

		onSave(shown);
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={info.icon}
			title={info.label}
			description={info.description}
			error={error}
			saveLabel={isNew ? "Add" : "Apply"}
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				{shown.type === "If" ? (
					<Labeled
						title="When"
						description="The steps under Then run when this holds, the others when it doesn't."
					>
						<ExpressionField
							label="Condition"
							value={shown.condition}
							variables={variables}
							placeholder="signal.weight >= 50"
							onChange={condition => set({ condition })}
						/>
					</Labeled>
				) : null}
				{shown.type === "Switch" ? (
					<>
						<Labeled
							title="Value"
							description="What the cases are compared with."
						>
							<ExpressionField
								label="Value"
								value={shown.value}
								variables={variables}
								placeholder="signal.kind"
								onChange={value => set({ value })}
							/>
						</Labeled>
						<Labeled
							title="Cases"
							description="Each case's values, separated by commas. Its steps are added in the list."
						>
							<div className="grid gap-2">
								{shown.cases.map((entry, index) => (
									<div key={index} className="flex items-center gap-2">
										<TextInput
											label={`Case ${index + 1} values`}
											value={entry.values.map(String).join(", ")}
											maxLength={1_000}
											onChange={text =>
												set({
													cases: shown.cases.map(
														(other, position) =>
															position === index
																? {
																		...other,
																		values: readValues(
																			text ??
																				""
																		)
																	}
																: other
													)
												})
											}
										/>
										<Button
											variant="ghost"
											size="icon"
											aria-label={`Remove case ${index + 1}`}
											disabled={shown.cases.length === 1}
											onClick={() =>
												set({
													cases: shown.cases.filter(
														(_, position) =>
															position !== index
													)
												})
											}
										>
											<X aria-hidden="true" className="size-4" />
										</Button>
									</div>
								))}
								<Button
									variant="secondary"
									className="h-9 w-fit gap-2 rounded-[6px]"
									disabled={shown.cases.length >= 25}
									onClick={() =>
										set({
											cases: [
												...shown.cases,
												{ values: [], steps: [] }
											]
										})
									}
								>
									<Plus aria-hidden="true" className="size-4" />
									Add a case
								</Button>
							</div>
						</Labeled>
					</>
				) : null}
				{shown.type === "SetVariable" ? (
					<>
						<Labeled title="Name" description="Later steps read it as vars.name.">
							<TextInput
								label="Variable name"
								value={shown.name}
								placeholder="strikes"
								maxLength={32}
								onChange={name => set({ name: (name ?? "").toLowerCase() })}
							/>
						</Labeled>
						<Labeled title="Value">
							<ExpressionField
								label="Value"
								value={shown.value}
								variables={variables}
								onChange={value => set({ value })}
							/>
						</Labeled>
					</>
				) : null}
				{shown.type === "Route" ? (
					<Row title="Flow">
						<Select
							label="Flow"
							value={shown.flow}
							options={[
								{ value: "", label: "Choose a flow" },
								...flows.map(flow => ({ value: flow.id, label: flow.name }))
							]}
							className="w-56"
							onChange={flow => set({ flow })}
						/>
					</Row>
				) : null}
				{shown.type === "Infraction" ? (
					<>
						<Row title="Punishment">
							<Select
								label="Punishment"
								value={shown.action}
								options={["Warn", "Mute", "Kick", "Ban"].map(value => ({
									value,
									label: value
								}))}
								className="w-40"
								onChange={action =>
									set({
										action,
										duration: action === "Mute" ? "1h" : null
									})
								}
							/>
						</Row>
						{shown.action === "Kick" ? null : (
							<Row
								title={shown.action === "Mute" ? "Length" : "Expires after"}
								description={
									shown.action === "Mute"
										? "From a minute up to 28 days."
										: undefined
								}
							>
								<DelayInput
									label={
										shown.action === "Mute"
											? "Length"
											: "Expires after"
									}
									offLabel={
										shown.action === "Mute"
											? undefined
											: shown.action === "Ban"
												? "Permanent"
												: "Never expires"
									}
									minimum={60_000}
									maximum={
										shown.action === "Mute"
											? 2_419_200_000
											: undefined
									}
									value={
										shown.duration
											? durationToMs(shown.duration)
											: null
									}
									onChange={delay =>
										set({
											duration:
												delay === null
													? null
													: msToDuration(delay)
										})
									}
								/>
							</Row>
						)}
						<Labeled
							title="Reason"
							description="Leave empty for the case's own reason."
						>
							<TextInput
								label="Reason"
								value={shown.reason}
								maxLength={1_024}
								onChange={reason =>
									set({ reason: reason?.trim() ? reason : null })
								}
							/>
						</Labeled>
					</>
				) : null}
				{shown.type === "AskJev" ? (
					<>
						<Row
							title="Signal"
							description="One of your custom signals that reads messages."
						>
							<Select
								label="Signal"
								value={shown.signal}
								options={[
									{ value: "", label: "Choose a signal" },
									...signals.map(signal => ({
										value: signal.id,
										label: signal.name
									}))
								]}
								className="w-56"
								onChange={signal => set({ signal })}
							/>
						</Row>
						<NumberRow
							title="Messages read"
							description="The case's latest, up to 20."
							value={shown.messages}
							minimum={1}
							maximum={20}
							onChange={messages => set({ messages })}
						/>
					</>
				) : null}
			</div>
		</EditorDialog>
	);
}

/**
 * Reads a Switch case's values from text: numbers and true or false as themselves, the rest as text.
 */
export function readValues(text: string): (string | number | boolean)[] {
	return text
		.split(",")
		.map(part => part.trim())
		.filter(Boolean)
		.slice(0, 25)
		.map(part =>
			part === "true"
				? true
				: part === "false"
					? false
					: /^-?\d+(?:\.\d+)?$/.test(part)
						? Number(part)
						: part
		);
}

/**
 * What's wrong with a step, in a sentence, or null when nothing is.
 */
function findStepProblem(step: Step): string | null {
	switch (step.type) {
		case "If":
			return step.condition.trim() ? null : "Write the condition.";
		case "Switch":
			if (!step.value.trim()) return "Write the value to compare.";
			return step.cases.some(entry => !entry.values.length)
				? "Give every case at least one value."
				: null;
		case "SetVariable":
			if (!/^[a-z][a-z0-9_]{0,31}$/.test(step.name))
				return "Name the variable with a letter, then up to 31 lowercase letters, numbers or _.";
			return step.value.trim() ? null : "Write the value.";
		case "Route":
			return step.flow ? null : "Choose a flow.";
		case "Infraction":
			return step.action === "Mute" && !step.duration ? "Give the mute a length." : null;
		case "AskJev":
			return step.signal ? null : "Choose a signal.";
		default:
			return null;
	}
}
