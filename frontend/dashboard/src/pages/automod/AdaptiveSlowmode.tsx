import type { ModerationSlowmodeGroup } from "@repaint/rules";
import { Plus, Timer, X } from "lucide-react";
import { useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { CountInput, DelayInput, spell } from "@/components/settings/Inputs";
import { EntityPicker } from "@/components/settings/Pickers";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { useRowKeys } from "@/lib/Rows";
import { cn } from "@/lib/Utils";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled, TextInput } from "@/pages/moderation/Shared";
import { EditorDialog, ItemRow, Row } from "./Shared";

type Trigger = Extract<ModerationSlowmodeGroup, { type: "Thresholds" }>["triggers"][number];

type Sensitivity = Extract<ModerationSlowmodeGroup, { type: "Automatic" }>["sensitivity"];

/** The most channels adaptive slowmode watches in one server. */
const MAXIMUM_CHANNELS = 100;

/** The most groups one server can have. */
const MAXIMUM_GROUPS = 25;

/** Discord's longest slowmode: 6 hours. */
const MAXIMUM_SLOWMODE = 21_600_000;

/** Channels that have slowmode: text and voice channels. */
const SLOWMODE_CHANNEL_TYPES = new Set([0, 2]);

const SENSITIVITIES: readonly {
	readonly value: Sensitivity;
	readonly label: string;
}[] = [
	{ value: "Low", label: "Low: 4 times busier" },
	{ value: "Normal", label: "Normal: 3 times busier" },
	{ value: "High", label: "High: 2 times busier" }
];

const NEW_TRIGGER: Trigger = { messages: 10, authors: 3, window_ms: 10_000, slowmode_ms: 5_000 };

/**
 * Auto Moderation › Adaptive Slowmode: groups of channels whose slowmode rises when they get busy.
 */
export function AdaptiveSlowmode() {
	const { workspace, draft, update } = useDraft();
	const settings = draft.adaptive_slowmode;
	const groups = settings.groups;
	const rows = useRowKeys(groups.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [isOpen, setOpen] = useState(false);
	const channelName = (id: string) =>
		workspace.channels.find(channel => channel.id === id)?.name ?? "a deleted channel";
	const summary = (group: ModerationSlowmodeGroup) => {
		const [first, ...rest] = group.channels.map(channelName);
		const where = rest.length ? `#${first} and ${rest.length} more` : `#${first}`;

		return group.type === "Automatic"
			? `${where}, up to ${spell(group.maximum_slowmode_ms)} when busy`
			: `${where}, by ${group.triggers.length === 1 ? "1 rule" : `${group.triggers.length} rules`}`;
	};
	const open = (index: number | null) => {
		setEditing(index);
		setOpen(true);
	};

	return (
		<>
			<SubpageHeader title="Adaptive Slowmode">
				<p className="text-[17px] text-muted-foreground">
					Repaint raises slowmode when channels get busy, then lowers it step by step
					once they calm down, back to what it was.
				</p>
			</SubpageHeader>

			<SettingSection
				label="Channel groups"
				note={`Up to ${MAXIMUM_GROUPS} groups and ${MAXIMUM_CHANNELS} channels in all. A channel can be in one group.`}
			>
				<Reveal isOpen={groups.length === (leaving === null ? 0 : 1)} gap={8}>
					<p className="rounded-lg bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						No channels are watched yet. Add a group to pick channels and how busy
						they can get.
					</p>
				</Reveal>
				{groups.map((group, index) => {
					const key = rows.keys[index]!;

					return (
						<ItemRow
							key={key}
							icon={Timer}
							title={group.name}
							summary={summary(group)}
							isNew={rows.isNew(key)}
							isLeaving={leaving === key}
							onEdit={() => open(index)}
							onRemove={() => setLeaving(key)}
							onGone={() => {
								setLeaving(null);
								rows.remove(index);
								update(
									config =>
										void config.adaptive_slowmode.groups.splice(
											index,
											1
										)
								);
							}}
						/>
					);
				})}
				<Button
					variant="secondary"
					className="w-fit gap-2 rounded-md"
					disabled={groups.length >= MAXIMUM_GROUPS}
					onClick={() => open(null)}
				>
					<Plus aria-hidden="true" className="size-4" />
					Add a group
				</Button>
			</SettingSection>

			<SettingSection label="Calming down">
				<SettingBox
					title="Calm period"
					description="How long a channel must stay calm before Repaint lowers its slowmode by one step."
					control={
						<DelayInput
							label="Calm period"
							value={settings.calm_period_ms}
							minimum={30_000}
							maximum={1_800_000}
							onChange={value =>
								value !== null &&
								update(
									config =>
										void (config.adaptive_slowmode.calm_period_ms =
											value)
								)
							}
						/>
					}
				/>
			</SettingSection>

			<GroupDialog
				open={isOpen}
				onOpenChange={setOpen}
				index={editing}
				onSave={group => {
					if (editing === null) rows.add();
					update(config => {
						if (editing === null) config.adaptive_slowmode.groups.push(group);
						else config.adaptive_slowmode.groups[editing] = group;
					});
				}}
			/>
		</>
	);
}

/**
 * Sets up one group: its channels, and whether Repaint judges busyness or the server's rules do.
 */
function GroupDialog({
	open,
	onOpenChange,
	index,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** The group being changed, or null to add one. */
	readonly index: number | null;
	readonly onSave: (group: ModerationSlowmodeGroup) => void;
}) {
	const { workspace, draft } = useDraft();
	const groups = draft.adaptive_slowmode.groups;
	const history = useHistory<ModerationSlowmodeGroup | null>(null);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	// Each opening starts from the group, or a new one.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(
				index === null
					? {
							type: "Automatic",
							name: `Group ${groups.length + 1}`,
							channels: [],
							maximum_slowmode_ms: 30_000,
							sensitivity: "Normal",
							minimum_messages: 15
						}
					: structuredClone(groups[index]!)
			);
			setError("");
		}
	}

	const group = history.value;

	if (!group) return null;

	const set = (edit: (next: ModerationSlowmodeGroup) => void) => {
		const next = structuredClone(group);

		edit(next);
		history.set(next);
		setError("");
	};
	// Channels in other groups can't be picked: a channel belongs to one group.
	const taken = new Set(
		groups.flatMap((other, position) => (position === index ? [] : other.channels))
	);
	const channels = workspace.channels.filter(
		channel =>
			SLOWMODE_CHANNEL_TYPES.has(channel.type) &&
			(!taken.has(channel.id) || group.channels.includes(channel.id))
	);
	const room = MAXIMUM_CHANNELS - taken.size;
	const setType = (type: ModerationSlowmodeGroup["type"]) => {
		if (type === group.type) return;

		history.set(
			type === "Automatic"
				? {
						type,
						name: group.name,
						channels: group.channels,
						maximum_slowmode_ms: 30_000,
						sensitivity: "Normal",
						minimum_messages: 15
					}
				: { type, name: group.name, channels: group.channels, triggers: [NEW_TRIGGER] }
		);
	};
	const save = () => {
		if (!group.name.trim()) return setError("Give the group a name.");
		if (!group.channels.length) return setError("Pick at least one channel.");
		if (group.type === "Thresholds") {
			if (group.triggers.some(trigger => trigger.authors > trigger.messages))
				return setError("A rule can't need more people than messages.");
		}

		onSave({ ...group, name: group.name.trim() });
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={Timer}
			title={index === null ? "Add a group" : group.name || "Group"}
			description="Its channels share how busy they can get. Each one is judged on its own."
			error={error}
			saveLabel={index === null ? "Add group" : "Apply"}
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<div className="grid gap-5 rounded-md bg-card p-4">
				<Labeled title="Name">
					<TextInput
						label="Group name"
						value={group.name}
						maxLength={64}
						isRequired
						onChange={name =>
							name !== null && set(next => void (next.name = name))
						}
					/>
				</Labeled>
				<Labeled
					title="Channels"
					description={`Text and voice channels. Channels in another group aren't listed. Room for ${Math.max(0, room - group.channels.length)} more.`}
				>
					<EntityPicker
						label="Channels in the group"
						noun="channel"
						value={group.channels}
						channels={channels}
						maximum={room}
						onChange={ids => set(next => void (next.channels = ids))}
					/>
				</Labeled>
			</div>

			<div
				role="radiogroup"
				aria-label="How it decides"
				className="grid grid-cols-2 gap-2"
			>
				{(
					[
						[
							"Automatic",
							"Automatic",
							"Repaint learns each channel's normal pace."
						],
						[
							"Thresholds",
							"My own rules",
							"Set how many messages set which slowmode."
						]
					] as const
				).map(([type, label, description]) => (
					<button
						key={type}
						type="button"
						role="radio"
						aria-checked={group.type === type}
						className={cn(
							"grid content-start gap-0.5 rounded-md px-4 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
							group.type === type
								? "bg-secondary ring-2 ring-primary"
								: "bg-card hover:bg-secondary/60"
						)}
						onClick={() => setType(type)}
					>
						<span className="text-[16px] font-semibold">{label}</span>
						<span className="text-[14.5px] text-muted-foreground">
							{description}
						</span>
					</button>
				))}
			</div>

			{group.type === "Automatic" ? (
				<div className="grid gap-5 rounded-md bg-card p-4">
					<Row
						title="Sensitivity"
						description="How much busier than normal a channel must get."
					>
						<Select
							label="Sensitivity"
							value={group.sensitivity}
							options={SENSITIVITIES}
							className="w-56"
							onChange={value =>
								set(
									next =>
										void ((next as typeof group).sensitivity =
											value as Sensitivity)
								)
							}
						/>
					</Row>
					<Row
						title="Highest slowmode"
						description="Repaint raises slowmode step by step, up to this."
					>
						<DelayInput
							label="Highest slowmode"
							value={group.maximum_slowmode_ms}
							maximum={MAXIMUM_SLOWMODE}
							onChange={value =>
								value !== null &&
								set(
									next =>
										void ((next as typeof group).maximum_slowmode_ms =
											value)
								)
							}
						/>
					</Row>
					<Row
						title="Fewest messages to trigger"
						description="Messages within 10 seconds needed however quiet the channel is, so a few quick replies don't set it off."
					>
						<CountInput
							label="Fewest messages to trigger"
							value={group.minimum_messages}
							minimum={3}
							maximum={1_000}
							onChange={value =>
								set(
									next =>
										void ((next as typeof group).minimum_messages =
											value)
								)
							}
						/>
					</Row>
				</div>
			) : (
				<Thresholds
					triggers={group.triggers}
					onChange={triggers =>
						set(next => void ((next as typeof group).triggers = triggers))
					}
				/>
			)}
		</EditorDialog>
	);
}

/**
 * A group's own rules, each one sentence. When several match, the highest slowmode wins.
 */
function Thresholds({
	triggers,
	onChange
}: {
	readonly triggers: readonly Trigger[];
	readonly onChange: (triggers: Trigger[]) => void;
}) {
	const edit = (index: number, change: Partial<Trigger>) =>
		onChange(
			triggers.map((trigger, position) =>
				position === index ? { ...trigger, ...change } : trigger
			)
		);

	return (
		<div className="grid gap-2">
			{triggers.map((trigger, index) => (
				<div
					key={index}
					className="grid gap-4 rounded-md bg-card p-4 duration-200 animate-in fade-in"
				>
					<div className="flex items-center justify-between">
						<span className="text-[16px] font-semibold">Rule {index + 1}</span>
						<button
							type="button"
							aria-label={`Remove rule ${index + 1}`}
							title="Remove"
							disabled={triggers.length === 1}
							className="-my-1.5 grid size-9 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
							onClick={() =>
								onChange(
									triggers.filter((_, position) => position !== index)
								)
							}
						>
							<X className="size-[18px]" />
						</button>
					</div>
					<div className="grid grid-cols-2 gap-x-5 gap-y-4 max-sm:grid-cols-1">
						<Labeled title="Messages">
							<div className="w-fit">
								<CountInput
									label="Messages"
									value={trigger.messages}
									minimum={2}
									maximum={10_000}
									onChange={messages => edit(index, { messages })}
								/>
							</div>
						</Labeled>
						<Labeled title="From at least this many people">
							<div className="w-fit">
								<CountInput
									label="From at least this many people"
									value={trigger.authors}
									maximum={Math.min(32, trigger.messages)}
									onChange={authors => edit(index, { authors })}
								/>
							</div>
						</Labeled>
						<Labeled title="Within">
							<DelayInput
								label="Within"
								value={trigger.window_ms}
								maximum={60_000}
								onChange={window_ms =>
									window_ms !== null && edit(index, { window_ms })
								}
							/>
						</Labeled>
						<Labeled title="Set slowmode to">
							<DelayInput
								label="Slowmode"
								value={trigger.slowmode_ms}
								maximum={MAXIMUM_SLOWMODE}
								onChange={slowmode_ms =>
									slowmode_ms !== null && edit(index, { slowmode_ms })
								}
							/>
						</Labeled>
					</div>
				</div>
			))}
			<Button
				variant="secondary"
				className="w-fit gap-2 rounded-md"
				disabled={triggers.length >= 10}
				onClick={() => onChange([...triggers, { ...NEW_TRIGGER }])}
			>
				<Plus aria-hidden="true" className="size-4" />
				Add a rule
			</Button>
			<p className="ml-1 text-sm text-subtle">
				Up to 10 rules. When several match, the highest slowmode wins.
			</p>
		</div>
	);
}
