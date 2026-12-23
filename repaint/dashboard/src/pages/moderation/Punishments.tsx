import type {
	InfractionConfig,
	InfractionCustomAction,
	InfractionThreshold
} from "@repaint/config";
import { isCommandEnabled } from "@repaint/config/commands";
import { MEDIA_EVIDENCE_WARNING } from "@repaint/dashboard-contracts";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import { useServerFn } from "@tanstack/react-start";
import {
	ArrowDown,
	MessageSquare,
	Pencil,
	Plus,
	Trash2,
	UserMinus,
	UserPlus,
	Users
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Reveal } from "@/components/message-editor/Parts";
import { ChannelSelect, EntityPicker } from "@/components/settings/Pickers";
import { CountInput, DelayInput } from "@/components/settings/Inputs";
import { SettingBox, SettingSection, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Switch } from "@/components/ui/Switch";
import { COMMAND_GUIDE, punishmentCommands, switchCommands } from "@/lib/Commands";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { useRowKeys } from "@/lib/Rows";
import {
	INFRACTION_ACTIONS,
	PUNISHMENTS,
	describeThreshold,
	readMessageId,
	durationToMs,
	msToDuration,
	type InfractionActionName
} from "@/lib/Moderation";
import { cn } from "@/lib/Utils";
import { LeavingRow } from "@/pages/commands/CustomCommands";
import {
	InlineSetting,
	Select,
	SettingsCard,
	StackedSetting
} from "@/pages/commands/editor/Fields";
import { MessageField } from "@/pages/commands/editor/Messages";
import { loadInfractionStepVariables } from "@/server/Settings";
import {
	Modal,
	ModalCancel,
	ModalFooter,
	useModalClose
} from "@/pages/moderation-dashboard/Controls";
import { Labeled, PickerBox, ReviewChannelBox, SwitchBox } from "./Shared";

type Change = (edit: (infractions: InfractionConfig) => void) => void;

const DAY = 86_400_000;

/** Ten years, the longest default expiry offered. */
const LONGEST = 3_650 * DAY;

const PLURALS: Readonly<Record<string, string>> = {
	Warn: "Warnings",
	Mute: "Mutes",
	Kick: "Kicks",
	Ban: "Bans"
};

/**
 * Duration text as milliseconds, or null for none, "permanent", or text this page can't show.
 */
function toMs(duration: string | null | undefined): number | null {
	return duration ? durationToMs(duration) : null;
}

/**
 * Moderation › Punishments: how warnings, mutes, kicks and bans work, when they escalate, and what
 * else happens with each.
 */
export function Punishments() {
	const { draft, update } = useDraft();
	const settings = draft.infractions;
	const change: Change = edit => update(config => edit(config.infractions));

	return (
		<>
			<SubpageHeader title="Punishments">
				<p className="text-[17px] text-muted-foreground">
					How warnings, mutes, kicks and bans work, when they escalate on their own,
					and what else happens with each.
				</p>
			</SubpageHeader>

			<PunishmentCommands />

			<SettingSection label="Defaults">
				<SwitchBox
					title="Record punishments done in Discord"
					description="Bans and timeouts given in Discord itself, not through Repaint, still get an infraction."
					checked={settings.track_native_punishments}
					onChange={checked =>
						change(
							infractions =>
								void (infractions.track_native_punishments = checked)
						)
					}
				/>
				<SwitchBox
					title="Add purged messages as evidence"
					description="When a moderator purges with a punishment, such as -m 10, the purge's transcript link is added to its evidence."
					checked={settings.purge_evidence}
					onChange={checked =>
						change(infractions => void (infractions.purge_evidence = checked))
					}
				/>
				<SettingBox
					title="How long punishments last"
					description="Used when a moderator doesn't say how long."
					details={
						<div className="mt-4 grid grid-cols-3 gap-5 border-t border-white/[0.06] pt-4 max-md:grid-cols-1">
							<Labeled title="Warnings">
								<DelayInput
									label="Warnings expire after"
									offLabel="Never expire"
									maximum={LONGEST}
									value={toMs(settings.defaults.warning_expiration)}
									onChange={delay =>
										change(
											infractions =>
												void (infractions.defaults.warning_expiration =
													delay === null
														? null
														: msToDuration(delay))
										)
									}
								/>
							</Labeled>
							<Labeled title="Mutes">
								<DelayInput
									label="Mutes last"
									offLabel="Ask every time"
									minimum={60_000}
									maximum={28 * DAY}
									value={toMs(settings.defaults.mute_expiration)}
									onChange={delay =>
										change(
											infractions =>
												void (infractions.defaults.mute_expiration =
													delay === null
														? null
														: msToDuration(delay))
										)
									}
								/>
							</Labeled>
							<Labeled title="Bans">
								<DelayInput
									label="Bans last"
									offLabel="Permanent"
									maximum={LONGEST}
									value={toMs(settings.defaults.ban_expiration)}
									onChange={delay =>
										change(
											infractions =>
												void (infractions.defaults.ban_expiration =
													delay === null
														? null
														: msToDuration(delay))
										)
									}
								/>
							</Labeled>
						</div>
					}
				/>
				<SettingBox
					title="Infractions per page"
					description="How many /list-infractions shows at once."
					control={
						<CountInput
							label="Infractions per page"
							value={settings.list_page_size}
							maximum={10}
							onChange={value =>
								change(
									infractions =>
										void (infractions.list_page_size = value)
								)
							}
						/>
					}
				/>
			</SettingSection>

			<ReasonsAndMessages change={change} />

			<SettingSection label="Immune roles">
				<PickerBox
					title="Can't be punished"
					description="Members with these roles can't be warned, muted, kicked or banned."
					value={settings.immune_roles.global}
					maximum={25}
					onChange={roles =>
						change(infractions => void (infractions.immune_roles.global = roles))
					}
				/>
				<SettingBox
					title="Immune to one kind"
					description="Members with these roles can still get the others."
					details={
						<div className="mt-4 grid grid-cols-2 gap-5 border-t border-white/[0.06] pt-4 max-md:grid-cols-1">
							{(["warn", "mute", "kick", "ban"] as const).map(kind => (
								<ImmuneField key={kind} kind={kind} change={change} />
							))}
						</div>
					}
				/>
			</SettingSection>

			<SettingSection label="Evidence">
				<PickerBox
					title="Can delete evidence"
					description="Anyone who can punish can add evidence. Deleting it, in Discord or on the moderation dashboard, takes one of these roles, Manage Server, or Administrator."
					value={settings.evidence_manager_roles}
					maximum={100}
					onChange={roles =>
						change(
							infractions => void (infractions.evidence_manager_roles = roles)
						)
					}
				/>
				<SettingBox
					title="Messages in an evidence transcript"
					description="When a moderator uses Punish Author or Add as Evidence on a message, Repaint saves it as a transcript with the author's messages before it. This is how many it saves in total."
					control={
						<CountInput
							label="Messages in an evidence transcript"
							value={settings.message_evidence_count}
							maximum={25}
							onChange={value =>
								change(
									infractions =>
										void (infractions.message_evidence_count = value)
								)
							}
						/>
					}
				/>
				<MediaEvidence change={change} />
			</SettingSection>

			<Escalation change={change} />

			<ExtraSteps change={change} />
		</>
	);
}

/**
 * The switch that gives moderators the punishment commands, and which of them they get. Turning it
 * on turns on all of them.
 */
function PunishmentCommands() {
	const { workspace, draft, update } = useDraft();
	const commands = punishmentCommands(workspace.commands);
	const isOn = commands.some(command => isCommandEnabled(command.name, draft));

	return (
		<SettingSection>
			<SettingBox
				title="Punishment commands"
				description="Moderators can warn, mute, kick and ban with Repaint, and look up infractions. Commands that are off don't show up in Discord. Automatic punishments and punish buttons work either way."
				control={
					<Switch
						checked={isOn}
						aria-label="Punishment commands"
						onCheckedChange={checked =>
							update(config => switchCommands(config, commands, checked))
						}
					/>
				}
				details={
					<Reveal isOpen={isOn}>
						<div className="mt-4 grid gap-4 border-t border-white/[0.06] pt-4">
							{(["Punishments", "Infractions"] as const).map(group => (
								<div
									key={group}
									role="group"
									aria-label={`${group} commands`}
									className="flex flex-wrap gap-2"
								>
									{commands
										.filter(
											command =>
												COMMAND_GUIDE[command.name]?.group ===
												group
										)
										.map(command => (
											<label
												key={command.name}
												title={
													COMMAND_GUIDE[command.name]
														?.description
												}
												className="flex h-10 cursor-pointer items-center gap-2.5 rounded-[6px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover"
											>
												<Checkbox
													checked={isCommandEnabled(
														command.name,
														draft
													)}
													onCheckedChange={checked =>
														update(config =>
															switchCommands(
																config,
																[command],
																checked === true
															)
														)
													}
												/>
												/{command.name}
											</label>
										))}
								</div>
							))}
						</div>
					</Reveal>
				}
			/>
		</SettingSection>
	);
}

/**
 * Saving files as evidence: turning it on takes accepting a warning, and the rest shows once it's
 * on.
 */
function MediaEvidence({ change }: { readonly change: Change }) {
	const { draft } = useDraft();
	const [isAsking, setAsking] = useState(false);
	const settings = draft.infractions.media_evidence;
	const isAccepted = settings.acceptance?.version === MEDIA_EVIDENCE_WARNING.version;
	const set = (edit: (settings: InfractionConfig["media_evidence"]) => void) =>
		change(infractions => edit(infractions.media_evidence));

	return (
		<div className="flex flex-col gap-2">
			<SettingBox
				title="Save files as evidence"
				description="Files attached to a punishment or the evidence command are copied to a channel in your server, and the infraction links to that message."
				control={
					<Switch
						checked={settings.enabled}
						aria-label="Save files as evidence"
						onCheckedChange={checked => {
							if (checked && !isAccepted) setAsking(true);
							else set(media => void (media.enabled = checked));
						}}
					/>
				}
				details={
					<Reveal isOpen={settings.enabled && !isAccepted}>
						<div className="flex flex-wrap items-center gap-3 pt-3">
							<p className="text-[15px] text-warning">
								The warning for this changed. Accept it before you save.
							</p>
							<Button
								variant="secondary"
								className="rounded-[6px]"
								onClick={() => setAsking(true)}
							>
								Read the warning
							</Button>
						</div>
					</Reveal>
				}
			/>
			<Reveal isOpen={settings.enabled} gap={8}>
				<div className="grid grid-cols-[minmax(0,1fr)] gap-2">
					<ReviewChannelBox
						title="Evidence channel"
						description="Where files are posted. Pick an age-restricted channel only staff can see. Files already posted stay where they are if you change it."
						purpose="be saved"
						warn={channel =>
							channel.isPublic
								? "Everyone in the server can see this channel."
								: channel.isManageable
									? null
									: "Repaint can't manage messages here, so it can't delete files if you pick another channel later."
						}
						value={settings.webhook}
						onChange={webhook => set(media => void (media.webhook = webhook))}
					/>
					<SwitchBox
						title="Save files from replied messages"
						description="When a moderator punishes someone or adds evidence by replying to a message, its files are saved too. --files and --no-files override this for one command."
						checked={settings.save_replied_files}
						onChange={checked =>
							set(media => void (media.save_replied_files = checked))
						}
					/>
					<SwitchBox
						title="Delete files with their evidence"
						description="Deleting evidence, or its infraction, also deletes its files from the channel."
						checked={settings.delete_stored_files}
						onChange={checked =>
							set(media => void (media.delete_stored_files = checked))
						}
					/>
					<SwitchBox
						title="Delete evidence with its message"
						description="Deleting a message in the evidence channel also deletes the evidence on it. Anyone who can delete messages there can then delete evidence, even without an evidence manager role."
						checked={settings.delete_with_message}
						onChange={checked =>
							set(media => void (media.delete_with_message = checked))
						}
					/>
					<SwitchBox
						title="Post files as spoilers"
						description="Files stay hidden until someone clicks them."
						checked={settings.spoiler}
						onChange={checked => set(media => void (media.spoiler = checked))}
					/>
				</div>
			</Reveal>
			{isAsking ? (
				<Modal title={MEDIA_EVIDENCE_WARNING.title} onClose={() => setAsking(false)}>
					{MEDIA_EVIDENCE_WARNING.paragraphs.map(paragraph => (
						<p key={paragraph} className="text-[15.5px] text-muted-foreground">
							{paragraph}
						</p>
					))}
					<ModalFooter>
						<ModalCancel />
						<AcceptWarning
							onAccept={() =>
								set(media => {
									media.enabled = true;
									// The bot fills in who accepted it and when as it saves.
									media.acceptance = {
										version: MEDIA_EVIDENCE_WARNING.version,
										user_id: "",
										accepted_at: 0
									};
								})
							}
						/>
					</ModalFooter>
				</Modal>
			) : null}
		</div>
	);
}

/**
 * Accepts the warning and closes the dialog it's in.
 */
function AcceptWarning({ onAccept }: { readonly onAccept: () => void }) {
	const close = useModalClose();

	return (
		<Button
			className="rounded-[6px]"
			onClick={() => {
				onAccept();
				close();
			}}
		>
			{MEDIA_EVIDENCE_WARNING.confirm}
		</Button>
	);
}

function ImmuneField({
	kind,
	change
}: {
	readonly kind: "warn" | "mute" | "kick" | "ban";
	readonly change: Change;
}) {
	const { workspace, draft } = useDraft();
	const title = `Can't be ${{ warn: "warned", mute: "muted", kick: "kicked", ban: "banned" }[kind]}`;

	return (
		<Labeled title={title}>
			<EntityPicker
				label={title}
				noun="role"
				value={draft.infractions.immune_roles[kind]}
				roles={workspace.roles}
				maximum={25}
				onChange={roles =>
					change(infractions => void (infractions.immune_roles[kind] = roles))
				}
			/>
		</Labeled>
	);
}

/**
 * Which actions need a reason, which DM the member, and which changes to an infraction DM them.
 */
function ReasonsAndMessages({ change }: { readonly change: Change }) {
	const { draft } = useDraft();
	const settings = draft.infractions;
	const toggle = (
		list: "enforce_reason_on" | "notify_target_on",
		action: InfractionActionName,
		checked: boolean
	) =>
		change(infractions => {
			const next = new Set<string>(infractions[list]);

			if (checked) next.add(action);
			else next.delete(action);
			infractions[list] = INFRACTION_ACTIONS.map(([name]) => name).filter(name =>
				next.has(name)
			);
		});
	const changes = [
		["ReasonUpdate", "Its reason changes"],
		["ExpirationUpdate", "Its expiry changes"],
		["Deletion", "It's deleted"]
	] as const;

	return (
		<SettingSection label="Reasons and DMs">
			<SettingBox
				title="For each action"
				description="Whether moderators must give a reason, and whether the member gets a DM."
				details={
					<div
						role="table"
						aria-label="Reasons and DMs for each action"
						className="mt-4 grid grid-cols-[1fr_auto_auto] items-center gap-x-8 gap-y-1 border-t border-white/[0.06] pt-4"
					>
						<div
							role="row"
							className="contents text-[14.5px] font-semibold text-muted-foreground"
						>
							<span role="columnheader">Action</span>
							<span role="columnheader" className="text-center">
								Needs a reason
							</span>
							<span role="columnheader" className="text-center">
								DMs the member
							</span>
						</div>
						{INFRACTION_ACTIONS.map(([action, label]) => (
							<div key={action} role="row" className="contents">
								<span role="rowheader" className="py-1.5 text-[15.5px]">
									{label}
								</span>
								<span role="cell" className="grid justify-center">
									<Checkbox
										aria-label={`${label} needs a reason`}
										checked={settings.enforce_reason_on.includes(
											action
										)}
										onCheckedChange={checked =>
											toggle(
												"enforce_reason_on",
												action,
												checked === true
											)
										}
									/>
								</span>
								<span role="cell" className="grid justify-center">
									<Checkbox
										aria-label={`${label} DMs the member`}
										checked={settings.notify_target_on.includes(
											action
										)}
										onCheckedChange={checked =>
											toggle(
												"notify_target_on",
												action,
												checked === true
											)
										}
									/>
								</span>
							</div>
						))}
					</div>
				}
			/>
			<SettingBox
				title="DM the member when an infraction changes"
				details={
					<div className="mt-3 flex flex-wrap gap-2">
						{changes.map(([key, label]) => (
							<label
								key={key}
								className="flex h-10 cursor-pointer items-center gap-2.5 rounded-[6px] bg-secondary px-3.5 text-[15px] transition-colors hover:bg-control-hover"
							>
								<Checkbox
									checked={settings.notify_target_on_management.includes(
										key
									)}
									onCheckedChange={checked =>
										change(infractions => {
											const next = new Set<string>(
												infractions.notify_target_on_management
											);

											if (checked) next.add(key);
											else next.delete(key);
											infractions.notify_target_on_management =
												changes
													.map(([name]) => name)
													.filter(name => next.has(name));
										})
									}
								/>
								{label}
							</label>
						))}
					</div>
				}
			/>
		</SettingSection>
	);
}

/**
 * Rules that punish a member once they've collected enough infractions. Each is added and changed
 * in a dialog, so a rule is only saved once it's whole.
 */
function Escalation({ change }: { readonly change: Change }) {
	const { draft } = useDraft();
	const thresholds = draft.infractions.thresholds;
	const rows = useRowKeys(thresholds.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	// The rule being edited: its place, or "new" for one being added.
	const [editing, setEditing] = useState<number | "new" | null>(null);
	const [isOpen, setOpen] = useState(false);
	const open = (target: number | "new") => {
		setEditing(target);
		setOpen(true);
	};

	return (
		<SettingSection
			label="Escalation"
			help="When a member triggers a rule, Repaint gives the punishment by itself. If several rules are reached at once, only the strongest is used."
		>
			<div className="flex flex-col gap-2">
				<Reveal isOpen={thresholds.length === (leaving === null ? 0 : 1)} gap={8}>
					<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
						No rules yet. Add one to punish members who keep collecting
						infractions, such as a mute after three warnings in a week.
					</p>
				</Reveal>
				{thresholds.map((threshold, index) => {
					const key = rows.keys[index]!;

					return (
						<LeavingRow
							key={key}
							isNew={rows.isNew(key)}
							isLeaving={leaving === key}
							onGone={() => {
								setLeaving(null);
								rows.remove(index);
								change(
									infractions =>
										void infractions.thresholds.splice(index, 1)
								);
							}}
						>
							<div className="group flex items-center gap-3 rounded-[10px] bg-card py-3 pr-3 pl-5">
								<button
									type="button"
									className="grid min-w-0 flex-1 gap-0.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-[6px]"
									onClick={() => open(index)}
								>
									<span className="text-lg font-semibold tracking-[-0.01em] first-letter:uppercase">
										{describeThreshold(threshold)}
									</span>
									<span className="text-[15px] text-muted-foreground">
										{threshold.type === "Automatic"
											? "Counts infractions Repaint gave by itself"
											: "Counts infractions moderators gave"}
										{threshold.repeat_punishment
											? ", and punishes again for each one after"
											: ""}
									</span>
								</button>
								<button
									type="button"
									aria-label="Edit this rule"
									title="Edit"
									className="grid size-9 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground"
									onClick={() => open(index)}
								>
									<Pencil className="size-[18px]" />
								</button>
								<button
									type="button"
									aria-label="Remove this rule"
									title="Remove"
									disabled={leaving !== null}
									className="grid size-9 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none"
									onClick={() => setLeaving(key)}
								>
									<Trash2 className="size-[18px]" />
								</button>
							</div>
						</LeavingRow>
					);
				})}
				<Button
					variant="secondary"
					className="w-fit gap-2 rounded-[6px]"
					onClick={() => open("new")}
				>
					<Plus aria-hidden="true" className="size-4" />
					Add a rule
				</Button>
			</div>
			<RuleDialog
				open={isOpen}
				onOpenChange={setOpen}
				rule={
					editing === null || editing === "new"
						? null
						: (thresholds[editing] ?? null)
				}
				others={thresholds.filter((_, index) => index !== editing)}
				onSave={rule => {
					if (editing === "new") rows.add();
					change(infractions => {
						if (editing === "new") infractions.thresholds.push(rule);
						else if (editing !== null) infractions.thresholds[editing] = rule;
					});
				}}
			/>
		</SettingSection>
	);
}

/** A new rule's starting point: a mute after three warnings in a week. */
const NEW_RULE: InfractionThreshold = {
	action: "Warn",
	type: "Manual",
	count: 3,
	time_window: 7 * DAY,
	punishment_action: "Mute",
	punishment_duration: "1h",
	repeat_punishment: false
};

/**
 * Adds or changes one escalation rule. Problems show at the bottom, and it can't be saved until
 * they're fixed.
 */
function RuleDialog({
	open,
	onOpenChange,
	rule,
	others,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** The rule being changed, or null to add one. */
	readonly rule: InfractionThreshold | null;
	/** The other rules, which it can't count the same thing as. */
	readonly others: readonly InfractionThreshold[];
	readonly onSave: (rule: InfractionThreshold) => void;
}) {
	const history = useHistory<InfractionThreshold>(NEW_RULE);
	const draft = history.value;
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	// Each opening starts from the rule, or the starting point for a new one.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(structuredClone(rule ?? NEW_RULE));
			setError("");
		}
	}

	const set = (edit: (next: InfractionThreshold) => void) => {
		const next = structuredClone(draft);

		edit(next);
		history.set(next);
		setError("");
	};
	const identity = (threshold: InfractionThreshold) =>
		JSON.stringify([
			threshold.action,
			threshold.type,
			threshold.count,
			threshold.time_window ?? null
		]);
	const save = () => {
		if (others.some(other => identity(other) === identity(draft)))
			return setError(
				"Another rule already counts the same infractions in the same window. Change the count, the window, or who gave them."
			);
		if (draft.punishment_action === "Mute" && !toMs(draft.punishment_duration))
			return setError("Choose how long the mute lasts.");

		onSave(draft);
		onOpenChange(false);
	};
	const punishment = draft.punishment_action;
	const lasts = punishment !== "Kick";

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-[calc(100dvh-max(2rem,10dvh)-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-[10px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-2xl"
				onOpenAutoFocus={event => event.preventDefault()}
				onKeyDown={undoKeys(history)}
			>
				<DialogHeader className="gap-1 px-6 pt-6 pb-5">
					<DialogTitle className="text-2xl font-bold tracking-tight">
						{rule ? "Edit rule" : "Add a rule"}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						Repaint punishes members by itself once they collect too many
						infractions.
					</DialogDescription>
				</DialogHeader>

				<div className="grid min-h-0 content-start overflow-y-auto px-6 pb-6">
					<RulePart title="When a member collects">
						<Sentence>
							<CountInput
								label="How many"
								value={draft.count}
								maximum={100}
								onChange={value => set(next => void (next.count = value))}
							/>
							<Select
								label="Which infractions it counts"
								value={draft.action}
								options={PUNISHMENTS.map(name => ({
									value: name,
									label: PLURALS[name]!.toLowerCase()
								}))}
								className="w-36 min-w-0"
								onChange={value =>
									set(
										next =>
											void (next.action =
												value as InfractionThreshold["action"])
									)
								}
							/>
							<Word>from</Word>
							<Select
								label="Who gave them"
								value={draft.type}
								options={[
									{ value: "Manual", label: "moderators" },
									{ value: "Automatic", label: "Repaint" }
								]}
								className="w-48 min-w-0"
								onChange={value =>
									set(
										next =>
											void (next.type =
												value as InfractionThreshold["type"])
									)
								}
							/>
						</Sentence>
						<Sentence>
							<Word>counted over</Word>
							<DelayInput
								label="Counted over"
								offLabel="all time"
								maximum={365 * DAY}
								value={draft.time_window ?? null}
								onChange={delay =>
									set(next => {
										if (delay === null) delete next.time_window;
										else next.time_window = delay;
									})
								}
							/>
						</Sentence>
					</RulePart>

					<ArrowDown
						aria-hidden="true"
						className="mx-auto my-2 size-5 text-subtle"
					/>

					<RulePart title="Repaint will">
						<Sentence>
							<Select
								label="Punishment"
								value={punishment}
								options={PUNISHMENTS.map(name => ({
									value: name,
									label: name.toLowerCase()
								}))}
								className="w-32 min-w-0"
								onChange={value =>
									set(next => {
										const action =
											value as InfractionThreshold["punishment_action"];

										next.punishment_action = action;
										if (action === "Kick")
											next.punishment_duration = null;
										// A mute always lasts a while, so one that had none gets an hour.
										else if (
											action === "Mute" &&
											!toMs(next.punishment_duration)
										)
											next.punishment_duration = "1h";
									})
								}
							/>
							<Word>them</Word>
						</Sentence>
						{/* Kicks don't last, so this folds away for them. */}
						<Reveal isOpen={lasts} gap={12}>
							<Sentence>
								<Word>lasting</Word>
								<DelayInput
									label="Punishment lasts"
									offLabel={
										punishment === "Mute"
											? undefined
											: punishment === "Warn"
												? "until removed"
												: "forever"
									}
									minimum={punishment === "Mute" ? 60_000 : 1_000}
									maximum={punishment === "Mute" ? 28 * DAY : LONGEST}
									value={toMs(draft.punishment_duration)}
									onChange={delay =>
										set(
											next =>
												void (next.punishment_duration =
													delay === null
														? null
														: msToDuration(delay))
										)
									}
								/>
							</Sentence>
						</Reveal>
					</RulePart>

					<label className="mt-4 flex cursor-pointer items-center gap-4 rounded-[10px] px-1">
						<span className="grid flex-1 gap-0.5">
							<span className="text-[16px] font-semibold">
								Punish again for each one after
							</span>
							<span className="text-[15px] text-muted-foreground">
								Off, it's given once, until older infractions stop counting.
							</span>
						</span>
						<Switch
							checked={draft.repeat_punishment}
							aria-label="Punish again for each one after"
							onCheckedChange={checked =>
								set(next => void (next.repeat_punishment = checked))
							}
						/>
					</label>
				</div>

				<div className="flex items-center gap-4 border-t border-white/[0.06] px-6 py-4">
					<p
						role={error ? "alert" : undefined}
						className={cn(
							"min-w-0 flex-1 text-[15px] first-letter:uppercase",
							error ? "text-destructive" : "text-muted-foreground"
						)}
					>
						{error || describeThreshold(draft)}
					</p>
					<DialogClose asChild>
						<Button variant="secondary" className="rounded-[6px]">
							Cancel
						</Button>
					</DialogClose>
					<Button className="rounded-[6px]" onClick={save}>
						{rule ? "Apply" : "Add rule"}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Half of a rule, read as a sentence: what it counts, or what it does.
 */
function RulePart({ title, children }: { readonly title: string; readonly children: ReactNode }) {
	return (
		<section className="flex flex-col gap-3 rounded-[10px] bg-card px-5 py-4">
			<h3 className="text-[15px] font-semibold text-muted-foreground">{title}</h3>
			{children}
		</section>
	);
}

/** Controls and words in a line that wraps like text. */
function Sentence({ children }: { readonly children: ReactNode }) {
	return <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">{children}</div>;
}

/** A word between a sentence's controls. */
function Word({ children }: { readonly children: ReactNode }) {
	return <span className="text-[16.5px]">{children}</span>;
}

type StepType = InfractionCustomAction["type"];

const STEP_TYPES: readonly {
	readonly type: StepType;
	readonly label: string;
	readonly icon: typeof UserPlus;
}[] = [
	{ type: "AddRoles", label: "Give roles", icon: UserPlus },
	{ type: "RemoveRoles", label: "Take roles", icon: UserMinus },
	{ type: "SetRoles", label: "Replace their roles", icon: Users },
	{ type: "CreateMessage", label: "Create a message", icon: MessageSquare }
];

/** Actions whose extra steps can only send messages. */
const MESSAGE_ONLY = new Set<InfractionActionName>(["Kick", "Ban", "Unban"]);

/**
 * What else happens after each action, such as giving a role or posting a message.
 */
function ExtraSteps({ change }: { readonly change: Change }) {
	const { draft } = useDraft();
	const [action, setAction] = useState<InfractionActionName>("Warn");
	// The tab picked, which leads the list while it slides over.
	const [chosen, setChosen] = useState<InfractionActionName>("Warn");
	const list = useRef<HTMLDivElement>(null);
	const switching = useRef<{ cancelled: boolean } | null>(null);
	const order = INFRACTION_ACTIONS.map(([name]) => name);

	/**
	 * Slides the list over to another action's, as pages slide between subpages: out to one side,
	 * then in from the other, toward the tab picked.
	 */
	const show = async (name: InfractionActionName) => {
		const element = list.current;

		if (name === chosen || !element) return;

		const direction = order.indexOf(name) < order.indexOf(chosen) ? -1 : 1;
		const run = { cancelled: false };

		if (switching.current) switching.current.cancelled = true;
		switching.current = run;
		setChosen(name);

		if (matchMedia("(prefers-reduced-motion: reduce)").matches) return setAction(name);

		const out = element.animate(
			[
				{ opacity: 1, transform: "translateX(0)" },
				{ opacity: 0, transform: `translateX(${-direction * 16}px)` }
			],
			{ duration: 115, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }
		);

		await out.finished.catch(() => undefined);
		if (run.cancelled) return;

		flushSync(() => setAction(name));
		out.cancel();
		element.animate(
			[
				{ opacity: 0, transform: `translateX(${direction * 22}px)` },
				{ opacity: 1, transform: "translateX(0)" }
			],
			{ duration: 215, easing: "cubic-bezier(.16, 1, .3, 1)" }
		);
	};

	return (
		<SettingSection
			label="Extra steps"
			help="These run after a moderator's punishment, not ones from Auto Moderation. Kicks, bans and unbans can only send messages, since the member is gone."
		>
			<div role="radiogroup" aria-label="Action" className="mb-1 flex flex-wrap gap-1.5">
				{INFRACTION_ACTIONS.map(([name, label]) => {
					const count = draft.infractions.actions[name].length;

					return (
						<button
							key={name}
							type="button"
							role="radio"
							aria-checked={chosen === name}
							className={cn(
								"flex h-10 items-center gap-2 rounded-[6px] px-3.5 text-[15.5px] transition-colors",
								chosen === name
									? "bg-secondary text-foreground"
									: "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
							)}
							onClick={() => void show(name)}
						>
							{label}
							{count ? (
								<span className="rounded-[4px] bg-background/60 px-1.5 text-[13.5px] tabular-nums">
									{count}
								</span>
							) : null}
						</button>
					);
				})}
			</div>

			<div ref={list}>
				<StepList key={action} action={action} change={change} />
			</div>
		</SettingSection>
	);
}

/**
 * One action's extra steps as rows. Each is added and changed in a dialog, so the page doesn't
 * shift while one is set up, and a step is only saved once it's whole.
 */
function StepList({
	action,
	change
}: {
	readonly action: InfractionActionName;
	readonly change: Change;
}) {
	const { workspace, draft } = useDraft();
	const variables = useStepVariables();
	const steps = draft.infractions.actions[action] as InfractionCustomAction[];
	const rows = useRowKeys(steps.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	// The step being edited: its place, or a new one being added.
	const [editing, setEditing] = useState<number | InfractionCustomAction | null>(null);
	const [isOpen, setOpen] = useState(false);
	const edit = (fn: (list: InfractionCustomAction[]) => void) =>
		change(infractions => fn(infractions.actions[action] as InfractionCustomAction[]));
	const available = STEP_TYPES.filter(
		entry =>
			(entry.type === "CreateMessage" || !MESSAGE_ONLY.has(action)) &&
			// Only messages can be added more than once.
			(entry.type === "CreateMessage" || !steps.some(step => step.type === entry.type))
	);
	const open = (target: number | InfractionCustomAction) => {
		setEditing(target);
		setOpen(true);
	};
	const roleNames = (ids: readonly string[]) =>
		ids
			.map(id => workspace.roles.find(role => role.id === id)?.name ?? "a deleted role")
			.join(", ");
	const summary = (step: InfractionCustomAction) => {
		if (step.type === "CreateMessage") {
			const channel = workspace.channels.find(entry => entry.id === step.channel_id);
			const variable = channelVariables(variables).find(
				entry => entry.value === step.channel_id
			);
			const place = channel
				? `#${channel.name}`
				: variable
					? variable.label.replace(/^The/, "the")
					: `channel ${step.channel_id}`;

			return `Posts in ${place}${step.reference_id ? " as a reply" : ""}${step.delete_after_ms ? ", then deletes it" : ""}`;
		}
		if (step.type === "SetRoles")
			return step.roles.length
				? `Their roles become ${roleNames(step.roles)}`
				: "Takes every role Repaint can";

		return `${step.type === "AddRoles" ? "Gives" : "Takes"} ${roleNames(step.roles)}`;
	};

	return (
		<div className="flex flex-col gap-2">
			<Reveal isOpen={steps.length === (leaving === null ? 0 : 1)} gap={8}>
				<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
					Nothing else happens after a {action.toLowerCase()}.
				</p>
			</Reveal>
			{steps.map((step, index) => {
				const key = rows.keys[index]!;
				const info = STEP_TYPES.find(entry => entry.type === step.type)!;

				return (
					<LeavingRow
						key={key}
						isNew={rows.isNew(key)}
						fadesIn={false}
						isLeaving={leaving === key}
						onGone={() => {
							setLeaving(null);
							rows.remove(index);
							edit(list => void list.splice(index, 1));
						}}
					>
						<div className="flex items-center gap-3 rounded-[10px] bg-card py-3 pr-3 pl-5">
							<info.icon
								aria-hidden="true"
								className="size-5 shrink-0 text-white"
							/>
							<button
								type="button"
								className="grid min-w-0 flex-1 gap-0.5 rounded-[6px] py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
								onClick={() => open(index)}
							>
								<span className="text-lg font-semibold tracking-[-0.01em]">
									{info.label}
								</span>
								<span className="truncate text-[15px] text-muted-foreground">
									{summary(step)}
								</span>
							</button>
							<button
								type="button"
								aria-label={`Edit ${info.label.toLowerCase()}`}
								title="Edit"
								className="grid size-9 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground"
								onClick={() => open(index)}
							>
								<Pencil className="size-[18px]" />
							</button>
							<button
								type="button"
								aria-label={`Remove ${info.label.toLowerCase()}`}
								title="Remove"
								disabled={leaving !== null}
								className="grid size-9 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none"
								onClick={() => setLeaving(key)}
							>
								<Trash2 className="size-[18px]" />
							</button>
						</div>
					</LeavingRow>
				);
			})}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="secondary"
						className="w-fit gap-2 rounded-[6px]"
						disabled={steps.length >= 10 || !available.length}
					>
						<Plus aria-hidden="true" className="size-4" />
						Add a step
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="min-w-52">
					{available.map(entry => (
						<DropdownMenuItem
							key={entry.type}
							className="gap-2.5 py-2 text-[15px]"
							onSelect={() =>
								open(
									entry.type === "CreateMessage"
										? {
												type: "CreateMessage",
												template: {
													content: "${target_mention} received ${infraction_action}. Case `${infraction_id}`.",
													allowed_mentions: { parse: [] }
												},
												channel_id: "",
												reference_id: null,
												delete_after_ms: null
											}
										: { type: entry.type, roles: [] }
								)
							}
						>
							<entry.icon aria-hidden="true" className="size-4" />
							{entry.label}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<StepDialog
				open={isOpen}
				onOpenChange={setOpen}
				step={typeof editing === "number" ? (steps[editing] ?? null) : editing}
				isNew={typeof editing !== "number"}
				action={action}
				onSave={step => {
					if (typeof editing !== "number") rows.add();
					edit(list => {
						if (typeof editing === "number") list[editing] = step;
						else list.push(step);
					});
				}}
			/>
		</div>
	);
}

/**
 * Sets up one extra step. Problems show at the bottom, and it can't be saved until they're fixed.
 */
function StepDialog({
	open,
	onOpenChange,
	step,
	isNew,
	action,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly step: InfractionCustomAction | null;
	readonly isNew: boolean;
	readonly action: InfractionActionName;
	readonly onSave: (step: InfractionCustomAction) => void;
}) {
	const { workspace } = useDraft();
	const variables = useStepVariables();
	const history = useHistory<InfractionCustomAction | null>(step);
	const draft = history.value;
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");
	// The reply's message as typed, an ID or a link, read when it's saved.
	const [reply, setReply] = useState("");

	// Each opening starts from the step.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(step && structuredClone(step));
			setReply(step?.type === "CreateMessage" ? (step.reference_id ?? "") : "");
			setError("");
		}
	}

	// Keeps showing the last step while the dialog fades out.
	const shown = draft ?? step;

	if (!shown) return null;

	const info = STEP_TYPES.find(entry => entry.type === shown.type)!;
	const set = (edit: (next: InfractionCustomAction) => void) => {
		const next = structuredClone(shown);

		edit(next);
		history.set(next);
		setError("");
	};
	const save = () => {
		if (shown.type === "CreateMessage" && !shown.channel_id)
			return setError("Choose a channel to post in.");

		const replyId = reply.trim() ? readMessageId(reply) : null;

		if (reply.trim() && !replyId)
			return setError("Reply to needs a message ID or message link.");
		if (shown.type === "CreateMessage") {
			onSave({ ...shown, reference_id: replyId });
			onOpenChange(false);

			return;
		}
		if ((shown.type === "AddRoles" || shown.type === "RemoveRoles") && !shown.roles.length)
			return setError("Pick at least one role.");

		onSave(shown);
		onOpenChange(false);
	};
	const verb = action.toLowerCase();

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-[calc(100dvh-max(2rem,10dvh)-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-[10px] border-0 bg-background p-0 shadow-[0_24px_64px_rgb(0_0_0/0.5)] sm:max-w-2xl"
				onOpenAutoFocus={event => event.preventDefault()}
				onKeyDown={undoKeys(history)}
			>
				<DialogHeader className="gap-1 px-6 pt-6 pb-5">
					<DialogTitle className="flex items-center gap-2.5 text-2xl font-bold tracking-tight">
						<info.icon aria-hidden="true" className="size-6 text-white" />
						{info.label}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						{shown.type === "CreateMessage"
							? `Repaint posts this after each ${verb}.`
							: shown.type === "AddRoles"
								? `The member gets these roles after each ${verb}.`
								: shown.type === "RemoveRoles"
									? `The member loses these roles after each ${verb}.`
									: `After each ${verb}, the member's roles become exactly these. With none, they lose every role Repaint can take.`}
					</DialogDescription>
				</DialogHeader>

				<div className="grid min-h-0 content-start gap-3 overflow-y-auto px-6 pb-6">
					{shown.type === "CreateMessage" ? (
						<SettingsCard>
							<InlineSetting label="Channel">
								<ChannelSelect
									label="Channel to post in"
									value={shown.channel_id}
									channels={workspace.channels}
									emptyLabel="Choose a channel"
									variables={channelVariables(variables)}
									allowsId
									className="w-64"
									onChange={channelId =>
										set(
											next =>
												void ((
													next as typeof shown
												).channel_id = channelId)
										)
									}
								/>
							</InlineSetting>
							<MessageField
								label="Message"
								value={shown.template}
								variables={variables ?? {}}
								onChange={template =>
									set(
										next =>
											void ((next as typeof shown).template =
												template as typeof shown.template)
									)
								}
							/>
							<InlineSetting
								label="Reply to"
								description="A message ID or link. It's posted as a reply to that message."
							>
								<input
									aria-label="Message to reply to"
									value={reply}
									placeholder="Nothing"
									spellCheck={false}
									className="h-10 w-64 rounded-[5px] bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
									onChange={event => {
										setReply(event.target.value);
										setError("");
									}}
								/>
							</InlineSetting>
							<InlineSetting label="Delete it after">
								<DelayInput
									label="Delete the message after"
									offLabel="Don't delete"
									value={shown.delete_after_ms}
									onChange={delay =>
										set(
											next =>
												void ((
													next as typeof shown
												).delete_after_ms = delay)
										)
									}
								/>
							</InlineSetting>
						</SettingsCard>
					) : (
						<SettingsCard>
							<StackedSetting label="Roles">
								<EntityPicker
									label={info.label}
									noun="role"
									value={shown.roles}
									roles={workspace.roles}
									maximum={25}
									onChange={roles =>
										set(
											next =>
												void ((next as typeof shown).roles =
													roles)
										)
									}
								/>
							</StackedSetting>
						</SettingsCard>
					)}
				</div>

				<div className="flex items-center gap-4 border-t border-white/[0.06] px-6 py-4">
					<p
						role={error ? "alert" : undefined}
						className="min-w-0 flex-1 text-[15px] text-destructive"
					>
						{error}
					</p>
					<DialogClose asChild>
						<Button variant="secondary" className="rounded-[6px]">
							Cancel
						</Button>
					</DialogClose>
					<Button className="rounded-[6px]" onClick={save}>
						{isNew ? "Add step" : "Apply"}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * The variables that hold a channel's ID, to post in, named by what they hold.
 */
export function channelVariables(variables: ResponseVariableDefinitions | null) {
	return Object.entries(variables ?? {})
		.filter(([name]) => name.endsWith("channel_id"))
		.map(([name, definition]) => ({
			value: `\${${name}}`,
			// "The Discord ID of the server's rules channel." reads as "The server's rules channel".
			label: definition.description
				.replace(/^The Discord ID of (the )?/, "The ")
				.replace(/\.$/, "")
		}));
}

let variablesRequest: Promise<ResponseVariableDefinitions> | null = null;

/**
 * The variables a step's message can use, loaded once for the whole page.
 */
function useStepVariables(): ResponseVariableDefinitions | null {
	const load = useServerFn(loadInfractionStepVariables);
	const [variables, setVariables] = useState<ResponseVariableDefinitions | null>(null);

	useEffect(() => {
		let isCurrent = true;

		variablesRequest ??= load().catch(error => {
			variablesRequest = null;
			throw error;
		});
		void variablesRequest.then(
			next => isCurrent && setVariables(next),
			() => undefined
		);

		return () => {
			isCurrent = false;
		};
	}, [load]);

	return variables;
}
