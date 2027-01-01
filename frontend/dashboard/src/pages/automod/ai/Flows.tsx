import { useServerFn } from "@tanstack/react-start";
import {
	FILTER_BYPASS_KIND,
	IMAGE_BACKUP_KINDS,
	MODERATION_FALLBACK_KIND,
	customSignalKind,
	type DetectionFlow,
	type DetectionFlowStep
} from "@repaint/rules";
import { checkFlow } from "@repaint/rules/browser";
import type { DashboardCaseSubject, DashboardFlowTest } from "@repaint/dashboard-contracts";
import { FlaskConical, Plus, Trash2, Workflow } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { CountInput } from "@/components/settings/Inputs";
import { SettingSection, SubpageHeader, ModerationLink } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { useRowKeys } from "@/lib/Rows";
import { LeavingRow } from "@/pages/commands/CustomCommands";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled, TextInput } from "@/pages/moderation/Shared";
import { testFlows } from "@/server/Settings";
import { EditorDialog, ItemRow, Row } from "../Shared";
import { AI_PARENT, NumberRow, SwitchRow, useDetection } from "./Parts";
import { FlowStepList, FlowStepsContext } from "./Steps";

type Flow = { -readonly [Key in Exclude<keyof DetectionFlow, "listens">]: DetectionFlow[Key] } & {
	listens: { sources: string[]; kinds: string[] };
};

/** Where signals come from, as people name them. */
const SOURCES = [
	{ value: "Content", label: "Content scanning" },
	{ value: "Risk", label: "Risk analysis" },
	{ value: "Report", label: "Member reports" },
	{ value: "Plugin", label: "Plugins" }
];

const CONFIDENCES = Array.from({ length: 21 }, (_, index) => index * 5).map(percent => ({
	value: String(percent / 100),
	label: `${percent}%`
}));

/**
 * AI Auto Moderation › Flows: which signals each flow takes, when it opens a case, and what it does.
 */
export function Flows() {
	const { workspace } = useDraft();
	const { detection, change } = useDetection();
	const flows = detection.flows as unknown as Flow[];
	const rows = useRowKeys(flows.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [isOpen, setOpen] = useState(false);
	const limit = workspace.limits.detection_flows;
	const write = (next: Flow[]) =>
		change(settings => void (settings.flows = next as unknown as typeof settings.flows));
	const open = (index: number | null) => {
		setEditing(index);
		setOpen(true);
	};

	return (
		<>
			<SubpageHeader title="Flows" parents={AI_PARENT}>
				<p className="text-[17px] text-muted-foreground">
					A flow adds up the signals it takes into a score for each member. When the
					score is high enough it opens a case, and its levels act on it or wait for
					a moderator.
				</p>
				<ModerationLink page="statistics" className="mt-2">
					See which flows need tuning in Statistics
				</ModerationLink>
			</SubpageHeader>

			<SettingSection label="Your flows" note={`Your plan runs up to ${limit} flows.`}>
				<Reveal isOpen={flows.length === (leaving === null ? 0 : 1)} gap={8}>
					<p className="rounded-lg bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						No flows yet. Turning on content scanning or a risk check adds one.
					</p>
				</Reveal>
				{flows.map((flow, index) => {
					const key = rows.keys[index]!;
					const isPaused = index >= limit;

					return (
						<ItemRow
							key={key}
							icon={Workflow}
							title={flow.name}
							summary={
								isPaused
									? "Paused: over your plan's limit"
									: !flow.enabled
										? "Off"
										: describeFlow(flow)
							}
							isDimmed={isPaused || !flow.enabled}
							isNew={rows.isNew(key)}
							isLeaving={leaving === key}
							control={
								<Switch
									checked={flow.enabled}
									aria-label={`${flow.name} on`}
									className="mr-1"
									onCheckedChange={checked =>
										write(
											flows.map((other, position) =>
												position === index
													? { ...other, enabled: checked }
													: other
											)
										)
									}
								/>
							}
							onEdit={() => open(index)}
							onRemove={() => setLeaving(key)}
							onGone={() => {
								setLeaving(null);
								rows.remove(index);
								write(flows.filter((_, position) => position !== index));
							}}
						/>
					);
				})}
				<Button
					variant="secondary"
					className="w-fit gap-2 rounded-md"
					disabled={flows.length >= limit}
					onClick={() => open(null)}
				>
					<Plus aria-hidden="true" className="size-4" />
					Add a flow
				</Button>
			</SettingSection>

			<FlowTest />

			<FlowDialog
				open={isOpen}
				onOpenChange={setOpen}
				flow={editing === null ? null : (flows[editing] ?? null)}
				others={flows.filter((_, position) => position !== editing)}
				onSave={flow => {
					if (editing === null) rows.add();
					write(
						editing === null
							? [...flows, flow]
							: flows.map((other, position) =>
									position === editing ? flow : other
								)
					);
				}}
			/>
		</>
	);
}

/**
 * What a flow takes and when it opens a case, in a line.
 */
function describeFlow(flow: Flow): string {
	const sources = flow.listens.sources.map(
		source => SOURCES.find(entry => entry.value === source)?.label.toLowerCase() ?? source
	);
	const kinds = flow.listens.kinds.length;
	const takes = [
		...sources,
		...(kinds ? [`${kinds} ${kinds === 1 ? "signal" : "signals"}`] : [])
	].join(", ");
	const levels = flow.levels.length;

	return `Takes ${takes || "nothing"}. Opens at ${flow.threshold}, ${levels} ${levels === 1 ? "level" : "levels"}`;
}

/**
 * A new flow, with the schema's defaults and a first level that alerts moderators.
 */
function newFlow(): Flow {
	return {
		id: "",
		name: "",
		enabled: true,
		listens: { sources: [], kinds: [] },
		case_subject: "member",
		threshold: 100,
		strong_weight: 60,
		min_kinds: 2,
		band_width: 50,
		on_signal: [],
		on_review: { confirmed: [], false_positive: [] },
		levels: [{ min_score: 100, review: "manual", steps: [{ type: "Notify" }] }],
		safety: { min_action_confidence: 0.5, act_on_fallback: false },
		overflow: "refuse"
	} as unknown as Flow;
}

/**
 * Sets up one flow.
 */
function FlowDialog({
	open,
	onOpenChange,
	flow,
	others,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** The flow being changed, or null to add one. */
	readonly flow: Flow | null;
	readonly others: readonly Flow[];
	readonly onSave: (flow: Flow) => void;
}) {
	const { detection } = useDetection();
	const history = useHistory<Flow | null>(null);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");
	const levelRows = useRowKeys(history.value?.levels.length ?? 0);
	const [leavingLevel, setLeavingLevel] = useState<number | null>(null);

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(flow ? structuredClone(flow) : newFlow());
			setError("");
		}
	}

	const shown = history.value;
	const context = useMemo(
		() => ({
			flows: others.map(other => ({ id: other.id, name: other.name })),
			// A question is about messages, so a signal that reads only profiles isn't offered.
			signals: detection.content_analysis.custom_signals
				.filter(signal => signal.reads !== "accounts")
				.map(signal => ({ id: signal.id, name: signal.name }))
		}),
		[others, detection.content_analysis.custom_signals]
	);

	if (!shown) return null;

	const set = (edit: Partial<Flow>) => {
		history.set({ ...shown, ...edit });
		setError("");
	};
	const kindNames = new Map([
		...[FILTER_BYPASS_KIND, MODERATION_FALLBACK_KIND, ...IMAGE_BACKUP_KINDS].map(
			({ kind, label }) => [kind, label] as const
		),
		...detection.content_analysis.custom_signals.map(
			signal => [customSignalKind(signal.id), signal.name] as const
		)
	]);
	// A listed kind stays a choice even when no signal has it any more, so it can be taken off.
	const kinds = [...new Set([...kindNames.keys(), ...shown.listens.kinds])];
	const toggle = (list: string[], value: string, checked: boolean) =>
		checked ? [...list, value] : list.filter(entry => entry !== value);
	const save = () => {
		const name = shown.name.trim();

		if (!name) return setError("Name the flow.");

		let id = shown.id;

		// The ID is set once, from the name: cases keep it, so changing it would start the flow over.
		if (!id) {
			const base =
				name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 28) || "flow";

			id = base;
			for (let suffix = 2; others.some(other => other.id === id); suffix++)
				id = `${base}-${suffix}`;
		}

		const candidate = { ...shown, id, name };
		const checked = checkFlow(candidate);

		if ("issues" in checked)
			return setError(checked.issues[0]?.message ?? "Something in the flow isn't right.");

		onSave(candidate);
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={Workflow}
			title={flow ? flow.name : "Add a flow"}
			description="Steps run in order. If and Switch steps run their branches."
			error={error}
			saveLabel={flow ? "Apply" : "Add flow"}
			size="lg"
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<FlowStepsContext.Provider value={context}>
				<div className="grid gap-5 rounded-md bg-card p-4">
					<Labeled title="Name">
						<TextInput
							label="Flow name"
							value={shown.name}
							placeholder="Such as Harassment"
							maxLength={80}
							onChange={value => set({ name: value ?? "" })}
						/>
					</Labeled>
				</div>

				<Part
					title="Takes"
					note="Every signal from these sources, and these signals one by one."
				>
					<div className="grid gap-5 rounded-md bg-card p-4">
						<CheckGrid
							items={SOURCES}
							value={shown.listens.sources}
							onChange={(value, checked) =>
								set({
									listens: {
										...shown.listens,
										sources: toggle(
											shown.listens.sources,
											value,
											checked
										)
									}
								})
							}
						/>
						{kinds.length ? (
							<Labeled
								title="Signals"
								description="To give a signal a flow of its own, list it here and not its whole source elsewhere."
							>
								<CheckGrid
									items={kinds.map(kind => ({
										value: kind,
										label: kindNames.get(kind) ?? kind
									}))}
									value={shown.listens.kinds}
									onChange={(value, checked) =>
										set({
											listens: {
												...shown.listens,
												kinds: toggle(
													shown.listens.kinds,
													value,
													checked
												)
											}
										})
									}
								/>
							</Labeled>
						) : null}
					</div>
				</Part>

				<Part
					title="When a signal arrives"
					note="Runs before it counts. Ignore keeps it out of this flow. Leave empty to count every signal."
				>
					<FlowStepList
						steps={shown.on_signal as DetectionFlowStep[]}
						place="arrival"
						onChange={steps => set({ on_signal: steps })}
					/>
				</Part>

				<Part title="Opening a case">
					<div className="grid gap-5 rounded-md bg-card p-4">
						<Row title="One case per">
							<Select
								label="One case per"
								value={shown.case_subject}
								options={[
									{ value: "member", label: "Member" },
									{ value: "signal", label: "Message" }
								]}
								className="w-40"
								onChange={value =>
									set({ case_subject: value as Flow["case_subject"] })
								}
							/>
						</Row>
						<NumberRow
							title="Opens at a score of"
							value={shown.threshold}
							minimum={1}
							maximum={10_000}
							onChange={threshold => set({ threshold })}
						/>
					</div>
				</Part>

				<Part
					title="As the score climbs"
					note="Each level runs once, when a case first reaches its score."
				>
					{shown.levels.map((level, index) => {
						const key = levelRows.keys[index]!;

						return (
							<LevelCard
								key={key}
								index={index}
								level={level as Flow["levels"][number]}
								isNew={levelRows.isNew(key)}
								isLeaving={leavingLevel === key}
								onChange={next =>
									set({
										levels: shown.levels.map((other, position) =>
											position === index ? next : other
										)
									})
								}
								onRemove={() => setLeavingLevel(key)}
								onGone={() => {
									setLeavingLevel(null);
									levelRows.remove(index);
									set({
										levels: shown.levels.filter(
											(_, position) => position !== index
										)
									});
								}}
							/>
						);
					})}
					<Button
						variant="secondary"
						className="w-fit gap-2 rounded-md"
						disabled={shown.levels.length >= 10}
						onClick={() => {
							const last = shown.levels.at(-1);

							levelRows.add();
							set({
								levels: [
									...shown.levels,
									{
										min_score: last
											? last.min_score + 100
											: shown.threshold,
										review: "manual",
										steps: [{ type: "Notify" }]
									}
								]
							});
						}}
					>
						<Plus aria-hidden="true" className="size-4" />
						Add a level
					</Button>
				</Part>

				<Part
					title="When a moderator confirms"
					note="These steps only alert and log. What's done to a member belongs in a level."
				>
					<FlowStepList
						steps={shown.on_review.confirmed as DetectionFlowStep[]}
						place="verdict"
						onChange={steps =>
							set({ on_review: { ...shown.on_review, confirmed: steps } })
						}
					/>
				</Part>
				<Part title="When a moderator calls it a false positive">
					<FlowStepList
						steps={shown.on_review.false_positive as DetectionFlowStep[]}
						place="verdict"
						onChange={steps =>
							set({ on_review: { ...shown.on_review, false_positive: steps } })
						}
					/>
				</Part>

				<Part title="More">
					<div className="grid gap-5 rounded-md bg-card p-4">
						<Row title="When the queue is full">
							<Select
								label="When the queue is full"
								value={shown.overflow}
								options={[
									{ value: "refuse", label: "Don't open new cases" },
									{
										value: "expire_oldest",
										label: "Expire this flow's oldest case"
									},
									{
										value: "close_automatically",
										label: "Act on new cases without review"
									}
								]}
								className="w-72"
								onChange={value =>
									set({ overflow: value as Flow["overflow"] })
								}
							/>
						</Row>
						<NumberRow
							title="Strong signal weight"
							description="A signal this heavy can open a case alone."
							value={shown.strong_weight}
							minimum={1}
							maximum={1_000}
							onChange={strong_weight => set({ strong_weight })}
						/>
						<NumberRow
							title="Kinds that open a case"
							description="Without a strong signal, this many different kinds must add up to the score."
							value={shown.min_kinds}
							minimum={1}
							maximum={10}
							onChange={min_kinds => set({ min_kinds })}
						/>
						<NumberRow
							title="Alert again every"
							description="Points the score must climb past the last alert."
							value={shown.band_width}
							minimum={1}
							maximum={10_000}
							onChange={band_width => set({ band_width })}
						/>
						<Row
							title="Confidence needed to act"
							description="Automatic levels only act on results at least this sure."
						>
							<Select
								label="Confidence needed to act"
								value={String(shown.safety.min_action_confidence)}
								options={CONFIDENCES}
								className="w-28"
								onChange={value =>
									set({
										safety: {
											...shown.safety,
											min_action_confidence: Number(value)
										}
									})
								}
							/>
						</Row>
						<SwitchRow
							title="Let fallback results act"
							description="Results from a fallback model may justify an automatic action."
							checked={shown.safety.act_on_fallback}
							onChange={checked =>
								set({
									safety: { ...shown.safety, act_on_fallback: checked }
								})
							}
						/>
					</div>
				</Part>
			</FlowStepsContext.Provider>
		</EditorDialog>
	);
}

/**
 * One level: the score it starts at, whether it waits for review, and its steps.
 */
function LevelCard({
	index,
	level,
	isNew,
	isLeaving,
	onChange,
	onRemove,
	onGone
}: {
	readonly index: number;
	readonly level: Flow["levels"][number];
	readonly isNew: boolean;
	readonly isLeaving: boolean;
	readonly onChange: (level: Flow["levels"][number]) => void;
	readonly onRemove: () => void;
	readonly onGone: () => void;
}) {
	return (
		<LeavingRow isNew={isNew} fadesIn={false} isLeaving={isLeaving} onGone={onGone}>
			<div className="grid gap-4 rounded-md bg-card p-4">
				<div className="flex flex-wrap items-center gap-3">
					<span className="text-[16px] font-semibold">
						Level {index + 1}, from a score of
					</span>
					<CountInput
						label={`Level ${index + 1} score`}
						value={level.min_score}
						minimum={1}
						maximum={100_000}
						onChange={min_score => onChange({ ...level, min_score })}
					/>
					<Select
						label={`Level ${index + 1} review`}
						value={level.review}
						options={[
							{ value: "manual", label: "Waits for a moderator" },
							{ value: "automatic", label: "Acts by itself" }
						]}
						className="w-56"
						onChange={review =>
							onChange({ ...level, review: review as typeof level.review })
						}
					/>
					<Button
						variant="ghost"
						size="icon"
						className="ml-auto"
						aria-label={`Remove level ${index + 1}`}
						onClick={onRemove}
					>
						<Trash2 aria-hidden="true" className="size-4" />
					</Button>
				</div>
				<FlowStepList
					steps={level.steps as DetectionFlowStep[]}
					place="level"
					onChange={steps => onChange({ ...level, steps })}
				/>
			</div>
		</LeavingRow>
	);
}

/**
 * A grid of checkboxes over a list.
 */
function CheckGrid({
	items,
	value,
	onChange
}: {
	readonly items: readonly { readonly value: string; readonly label: string }[];
	readonly value: readonly string[];
	readonly onChange: (value: string, checked: boolean) => void;
}) {
	return (
		<div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
			{items.map(item => (
				<label
					key={item.value}
					className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-sm bg-secondary px-3 py-2 text-[15.5px]"
				>
					<Checkbox
						checked={value.includes(item.value)}
						onCheckedChange={checked => onChange(item.value, checked === true)}
					/>
					{item.label}
				</label>
			))}
		</div>
	);
}

/**
 * A titled part of the flow's dialog.
 */
function Part({
	title,
	note,
	children
}: {
	readonly title: string;
	readonly note?: string;
	readonly children: ReactNode;
}) {
	return (
		<section className="mt-3 grid gap-2.5">
			<div className="ml-1 grid gap-0.5">
				<h3 className="text-[17px] font-bold tracking-[-0.01em] text-muted-foreground">
					{title}
				</h3>
				{note ? <p className="text-[14px] text-subtle">{note}</p> : null}
			</div>
			{children}
		</section>
	);
}

const STATUS_WORDS: Record<
	Extract<DashboardFlowTest, { status: "ran" }>["cases"][number]["status"],
	string
> = {
	waiting: "would wait for review",
	acted: "would act by itself",
	closed: "would close, doing nothing",
	moved: "would move to another flow",
	expired: "would expire to make room"
};

/**
 * Names what a case is about.
 */
function formatSubject(subject: DashboardCaseSubject): string {
	if (subject.member)
		return (
			subject.member.name ??
			(subject.member.username ? `@${subject.member.username}` : subject.member.id)
		);
	if (subject.type === "Channel")
		return subject.channel?.name ? `#${subject.channel.name}` : subject.id;

	return subject.type === "Server" ? "This server" : subject.id;
}

/**
 * Runs the flows as they're set now over the server's stored signals.
 */
function FlowTest() {
	const { workspace, draft } = useDraft();
	const run = useServerFn(testFlows);
	const [result, setResult] = useState<DashboardFlowTest | null>(null);
	const [error, setError] = useState("");
	const [isRunning, setRunning] = useState(false);
	const ran = result?.status === "ran" ? result : null;

	return (
		<SettingSection
			label="Test"
			note="Runs every flow as it's set now, saved or not, over your server's stored signals. Nothing is saved or acted on."
		>
			<div className="flex flex-col gap-4 rounded-lg bg-card px-5 py-4">
				<div className="flex items-center gap-4">
					<p className="flex-1 text-[15.5px] text-muted-foreground">
						See which cases your flows would have opened.
					</p>
					<Button
						variant="secondary"
						className="gap-2 rounded-md"
						disabled={isRunning}
						aria-busy={isRunning}
						onClick={() => {
							setRunning(true);
							setError("");
							run({
								data: {
									guildId: workspace.server.id,
									csrfToken: workspace.csrfToken,
									detection: JSON.stringify(draft.detection)
								}
							})
								.then(setResult)
								.catch(() =>
									setError(
										"The test couldn't run. Try again in a moment."
									)
								)
								.finally(() => setRunning(false));
						}}
					>
						<FlaskConical aria-hidden="true" className="size-4" />
						{isRunning ? "Testing…" : "Test flows"}
					</Button>
				</div>
				<Reveal isOpen={Boolean(error) || result?.status === "invalid"} gap={16}>
					<p role="alert" className="text-[15px] text-destructive">
						{error || (result?.status === "invalid" ? result.problem : "")}
					</p>
				</Reveal>
				<Reveal isOpen={Boolean(ran)} gap={16}>
					{ran ? (
						<div className="grid gap-3 border-t border-border pt-4">
							<p className="text-[15.5px]">
								{ran.signals} signals from the last {ran.days} days opened{" "}
								{ran.totals.cases} cases: {ran.totals.acted} would act by
								themselves and {ran.totals.waiting} would wait.{" "}
								{ran.totals.ignored} signals were ignored,{" "}
								{ran.totals.routed} moved to another flow, and a full queue
								turned {ran.totals.refused} cases away.
							</p>
							{ran.cases.length ? (
								<ul className="grid gap-2">
									{ran.cases.map((found, index) => (
										<li
											key={index}
											className="grid gap-0.5 rounded-md bg-secondary px-4 py-3"
										>
											<span className="text-[15.5px] font-semibold">
												{found.flowName}:{" "}
												{formatSubject(found.subject)}
											</span>
											<span className="text-[14.5px] text-muted-foreground">
												{[
													`Score ${found.peakScore}`,
													STATUS_WORDS[found.status],
													found.isEscalated
														? "escalated"
														: null,
													found.isUnread
														? "a condition couldn't be read"
														: null
												]
													.filter(Boolean)
													.join(", ")}
												{found.actions.length
													? `. ${found.actions.join(", ")}`
													: ""}
											</span>
										</li>
									))}
								</ul>
							) : (
								<p className="text-[15.5px] text-muted-foreground">
									The flows wouldn't have opened any case.
								</p>
							)}
						</div>
					) : null}
				</Reveal>
			</div>
		</SettingSection>
	);
}
