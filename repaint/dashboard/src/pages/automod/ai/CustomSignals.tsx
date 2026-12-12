import { RESERVED_CUSTOM_SIGNAL, type CustomSignal } from "@repaint/config/detection";
import { tierLimit, type TierId } from "@repaint/config/tiers";
import { Plus, Sparkles } from "lucide-react";
import { useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { DelayInput, spell } from "@/components/settings/Inputs";
import { SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { durationToMs, msToDuration } from "@/lib/Moderation";
import { useRowKeys } from "@/lib/Rows";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled, TextInput } from "@/pages/moderation/Shared";
import { EditorDialog, ItemRow, Row } from "../Shared";
import { AI_PARENT, ConditionField, CUTOFFS, NumberRow, SwitchRow, useDetection } from "./Parts";

type Signal = { -readonly [Key in keyof CustomSignal]: CustomSignal[Key] };

const READS = [
	{ value: "messages", label: "Messages" },
	{ value: "accounts", label: "Member profiles" },
	{ value: "both", label: "Both" }
];

const CONFIDENCES = Array.from({ length: 20 }, (_, index) => index * 5).map(percent => ({
	value: String(percent / 100),
	label: percent ? `${percent}%` : "Any"
}));

/** Compares names the way a person would. */
const comparable = (name: string) => name.normalize("NFKC").toLowerCase();

/**
 * AI Auto Moderation › Custom signals: your own checks, described in plain language for Jev.
 */
export function CustomSignals() {
	const { workspace } = useDraft();
	const { detection, change } = useDetection();
	const signals = detection.content_analysis.custom_signals as Signal[];
	const rows = useRowKeys(signals.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [isOpen, setOpen] = useState(false);
	const limit = tierLimit("custom_signals", workspace.tier as TierId);
	const write = (next: Signal[]) =>
		change(settings => void (settings.content_analysis.custom_signals = next));
	const open = (index: number | null) => {
		setEditing(index);
		setOpen(true);
	};

	return (
		<>
			<SubpageHeader title="Custom signals" parents={AI_PARENT}>
				<p className="text-[17px] text-muted-foreground">
					Describe what to look for, as you would to a new moderator. Jev scores each
					scanned message against it, and a high enough score becomes a signal.
				</p>
			</SubpageHeader>

			<SettingSection
				label="Your signals"
				note={`Your plan runs up to ${limit} custom signals. They need content scanning on.`}
			>
				<Reveal isOpen={!signals.length} gap={8}>
					<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						No custom signals yet.
					</p>
				</Reveal>
				{signals.map((signal, index) => {
					const key = rows.keys[index]!;
					const isPaused = index >= limit;

					return (
						<ItemRow
							key={key}
							icon={Sparkles}
							title={signal.name}
							summary={
								isPaused
									? "Paused: over your plan's limit"
									: !signal.enabled
										? "Off"
										: `Reads ${READS.find(entry => entry.value === signal.reads)!.label.toLowerCase()}, adds ${signal.weight}, counts for ${spell(durationToMs(signal.expires_after) ?? 0)}`
							}
							isDimmed={isPaused || !signal.enabled}
							isNew={rows.isNew(key)}
							isLeaving={leaving === key}
							control={
								<Switch
									checked={signal.enabled}
									aria-label={`${signal.name} on`}
									className="mr-1"
									onCheckedChange={checked =>
										write(
											signals.map((other, position) =>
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
								write(signals.filter((_, position) => position !== index));
							}}
						/>
					);
				})}
				<Button
					variant="secondary"
					className="w-fit gap-2 rounded-[6px]"
					onClick={() => open(null)}
				>
					<Plus aria-hidden="true" className="size-4" />
					Add a signal
				</Button>
			</SettingSection>

			<SignalDialog
				open={isOpen}
				onOpenChange={setOpen}
				signal={editing === null ? null : (signals[editing] ?? null)}
				others={signals.filter((_, position) => position !== editing)}
				onSave={signal => {
					if (editing === null) rows.add();
					write(
						editing === null
							? [...signals, signal]
							: signals.map((other, position) =>
									position === editing ? signal : other
								)
					);
				}}
			/>
		</>
	);
}

/**
 * Sets up one custom signal.
 */
function SignalDialog({
	open,
	onOpenChange,
	signal,
	others,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** The signal being changed, or null to add one. */
	readonly signal: Signal | null;
	readonly others: readonly Signal[];
	readonly onSave: (signal: Signal) => void;
}) {
	const history = useHistory<Signal | null>(null);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(
				signal
					? structuredClone(signal)
					: {
							id: "",
							name: "",
							instructions: "",
							enabled: true,
							cutoff: 2,
							weight: 100,
							min_confidence: 0,
							expires_after: "24h",
							ask_when: "",
							only_when_asked: false,
							reads: "messages"
						}
			);
			setError("");
		}
	}

	const shown = history.value;

	if (!shown) return null;

	const set = (edit: Partial<Signal>) => {
		history.set({ ...shown, ...edit });
		setError("");
	};
	const save = () => {
		const name = shown.name.trim();

		if (!name) return setError("Name the signal.");
		if (comparable(name) === comparable(RESERVED_CUSTOM_SIGNAL.name))
			return setError("That name belongs to a built-in signal.");
		if (others.some(other => comparable(other.name) === comparable(name)))
			return setError("Another signal has that name.");
		if (!shown.instructions.trim()) return setError("Describe what to look for.");
		if (shown.only_when_asked && shown.reads === "accounts")
			return setError(
				"A signal asked only by a flow reads messages, so pick Messages or Both."
			);

		let id = shown.id;

		// The ID is set once, from the name: changing it later would start the signal over.
		if (!id) {
			const base =
				name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "_")
					.replace(/^_+|_+$/g, "")
					.slice(0, 28) || "signal";

			id = base;
			for (
				let suffix = 2;
				id === RESERVED_CUSTOM_SIGNAL.id || others.some(other => other.id === id);
				suffix++
			)
				id = `${base}_${suffix}`;
		}

		onSave({ ...shown, id, name, instructions: shown.instructions.trim() });
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={Sparkles}
			title={signal ? signal.name : "Add a signal"}
			description="Jev scores what it reads against your description."
			error={error}
			saveLabel={signal ? "Apply" : "Add signal"}
			size="lg"
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				<Labeled title="Name">
					<TextInput
						label="Signal name"
						value={shown.name}
						placeholder="Such as Insults"
						maxLength={80}
						onChange={value => set({ name: value ?? "" })}
					/>
				</Labeled>
				<Labeled
					title="Look for"
					description="In plain language, as you would tell a new moderator."
				>
					<textarea
						aria-label="Look for"
						value={shown.instructions}
						rows={5}
						maxLength={1_000}
						placeholder="Such as: insults aimed at another member, not jokes between friends."
						className="min-h-28 w-full resize-y rounded-[5px] bg-secondary px-3 py-2.5 text-[15.5px] leading-6 outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
						onChange={event => set({ instructions: event.target.value })}
					/>
				</Labeled>
				<Row title="Reads">
					<Select
						label="Reads"
						value={shown.reads}
						options={READS}
						className="w-48"
						onChange={value => set({ reads: value as Signal["reads"] })}
					/>
				</Row>
			</div>

			<div className="mt-2 grid gap-5 rounded-[8px] bg-card p-4">
				<Row title="Signal at" description="How sure Jev must be.">
					<Select
						label="Signal at"
						value={String(shown.cutoff)}
						options={CUTOFFS}
						className="w-64"
						onChange={value => set({ cutoff: Number(value) })}
					/>
				</Row>
				<NumberRow
					title="Weight"
					description="How much each signal adds to a member's score."
					value={shown.weight}
					minimum={0}
					maximum={1_000}
					onChange={weight => set({ weight })}
				/>
				<Row title="Counts for" description="From a minute to 90 days.">
					<DelayInput
						label="Counts for"
						minimum={60_000}
						maximum={7_776_000_000}
						value={durationToMs(shown.expires_after) ?? 86_400_000}
						onChange={delay =>
							delay !== null && set({ expires_after: msToDuration(delay) })
						}
					/>
				</Row>
				<Row
					title="Lowest confidence"
					description="Results Jev is less sure of don't count."
				>
					<Select
						label="Lowest confidence"
						value={String(shown.min_confidence)}
						options={CONFIDENCES}
						className="w-28"
						onChange={value => set({ min_confidence: Number(value) })}
					/>
				</Row>
			</div>

			<div className="mt-2 grid gap-5 rounded-[8px] bg-card p-4">
				<ConditionField
					title="Only ask when"
					description="Such as in one channel, or for new members. Leave empty to ask about everything it reads."
					value={shown.ask_when}
					onChange={value => set({ ask_when: value })}
				/>
				<SwitchRow
					title="Only when a flow asks"
					description="It's never asked in scans, only when a flow's step asks Jev about a case."
					checked={shown.only_when_asked}
					onChange={checked => set({ only_when_asked: checked })}
				/>
			</div>
		</EditorDialog>
	);
}
