import { useServerFn } from "@tanstack/react-start";
import type {
	AutomodAction,
	AutomodMessage,
	AutomodNameAction,
	ThresholdAction
} from "@repaint/config";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import {
	BellRing,
	Gavel,
	Mail,
	MessageSquare,
	MessageSquareX,
	Plus,
	UserMinus,
	UserPen,
	UserPlus,
	Users,
	type LucideIcon
} from "lucide-react";
import { useEffect, useState } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { ChannelSelect, EntityPicker } from "@/components/settings/Pickers";
import { SettingSection } from "@/components/settings/Layout";
import { DelayInput, spell } from "@/components/settings/Inputs";
import { Button } from "@/components/ui/Button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { durationToMs, msToDuration } from "@/lib/Moderation";
import { useRowKeys } from "@/lib/Rows";
import { Select } from "@/pages/commands/editor/Fields";
import { MessageField } from "@/pages/commands/editor/Messages";
import { channelVariables } from "@/pages/moderation/Punishments";
import { Labeled } from "@/pages/moderation/Shared";
import { loadAutomodMessageVariables, loadThresholdMessageVariables } from "@/server/Settings";
import { EditorDialog, ItemRow, Row } from "./Shared";

/**
 * Any action a rule can take: a message rule's, a name rule's, a Discord rule's follow-up, or an
 * escalation rule's.
 */
export type Action = AutomodAction | AutomodNameAction | ThresholdAction;

type ActionType = Action["type"];

type Infractions = Extract<Action, { type: "CreateInfractions" }>;

/**
 * Which list the actions belong to, since each allows different ones.
 */
export type ActionKind = "message" | "name" | "native" | "threshold";

/**
 * Every action, what it's called, and which lists allow it.
 */
const ACTION_TYPES: readonly {
	readonly type: ActionType;
	readonly label: string;
	readonly icon: LucideIcon;
	readonly kinds: readonly ActionKind[];
}[] = [
	{ type: "Delete", label: "Delete the message", icon: MessageSquareX, kinds: ["message"] },
	{ type: "Rename", label: "Give them a neutral name", icon: UserPen, kinds: ["name"] },
	{
		type: "CreateInfractions",
		label: "Punish them",
		icon: Gavel,
		kinds: ["message", "name", "native", "threshold"]
	},
	{
		type: "CreateMessage",
		label: "Create a message",
		icon: MessageSquare,
		kinds: ["message", "native", "threshold"]
	},
	{
		type: "Alert",
		label: "Alert moderators",
		icon: BellRing,
		kinds: ["message", "name", "native"]
	},
	{
		type: "DirectMessage",
		label: "DM the member",
		icon: Mail,
		kinds: ["message", "name", "native", "threshold"]
	},
	{
		type: "AddRoles",
		label: "Give roles",
		icon: UserPlus,
		kinds: ["message", "name", "native", "threshold"]
	},
	{
		type: "RemoveRoles",
		label: "Take roles",
		icon: UserMinus,
		kinds: ["message", "name", "native", "threshold"]
	},
	{
		type: "SetRoles",
		label: "Replace their roles",
		icon: Users,
		kinds: ["message", "name", "native", "threshold"]
	}
];

/** Actions that can be added more than once. */
const REPEATABLE = new Set<ActionType>(["CreateMessage", "Alert"]);

/** Actions with nothing to set up, added as they are. */
const PLAIN = new Set<ActionType>(["Delete", "Rename"]);

/** The punishments one action can give, in the order they're given. */
const PUNISHMENTS = [
	{ key: "warn", label: "Warn", noun: "Warning", verb: "Warns" },
	{ key: "mute", label: "Mute", noun: "Mute", verb: "Mutes" },
	{ key: "kick", label: "Kick", noun: "Kick", verb: "Kicks" },
	{ key: "ban", label: "Ban", noun: "Ban", verb: "Bans" }
] as const;

type PunishmentKey = (typeof PUNISHMENTS)[number]["key"];

/** Discord's shortest and longest timeout. */
const MUTE_RANGE = { minimum: 60_000, maximum: 28 * 86_400_000 };

/**
 * The message an escalation rule's new message starts with.
 */
const THRESHOLD_TEMPLATE = {
	content: "${target_mention} (`${target_id}`) reached ${threshold_count} ${threshold_action} infractions.",
	allowed_mentions: { parse: [] }
};

/**
 * A new action of a type, ready to set up.
 */
function newAction(type: ActionType, kind: ActionKind): Action {
	if (kind === "threshold")
		switch (type) {
			case "CreateMessage":
				return {
					type,
					template: structuredClone(THRESHOLD_TEMPLATE),
					channel_id: "",
					reference_id: null,
					delete_after_ms: null
				};
			case "DirectMessage":
				return { type, template: structuredClone(THRESHOLD_TEMPLATE) };
			case "CreateInfractions":
				return {
					type,
					warn: null,
					mute: {
						reason: "Reached an escalation rule.",
						duration: "1h",
						notify_target: null,
						run_actions: true
					},
					kick: null,
					ban: null
				};
		}

	switch (type) {
		case "Delete":
		case "Rename":
			return { type } as Action;
		case "CreateMessage":
			return {
				type,
				message_id: "",
				channel_id: "${message_channel_id}",
				reference_id: null,
				delete_after_ms: null
			};
		case "Alert":
		case "DirectMessage":
			return { type, message_id: "" } as Action;
		case "CreateInfractions":
			return {
				type,
				warn: {
					reason: "Broke an Auto Moderation rule.",
					duration: null,
					notify_target: null
				},
				mute: null,
				kick: null,
				ban: null
			};
		case "SetRoles":
		case "AddRoles":
		case "RemoveRoles":
			return { type, roles: [] };
	}
}

/**
 * A rule's actions as rows, run top to bottom. Each is set up in a dialog.
 */
export function ActionList({
	kind,
	actions,
	onChange
}: {
	readonly kind: ActionKind;
	readonly actions: readonly Action[];
	readonly onChange: (actions: Action[]) => void;
}) {
	const { workspace } = useDraft();
	const rows = useRowKeys(actions.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | Action | null>(null);
	const [isOpen, setOpen] = useState(false);
	const available = ACTION_TYPES.filter(
		entry =>
			entry.kinds.includes(kind) &&
			(REPEATABLE.has(entry.type) || !actions.some(action => action.type === entry.type))
	);
	const roleNames = (ids: readonly string[]) =>
		ids
			.map(id => workspace.roles.find(role => role.id === id)?.name ?? "a deleted role")
			.join(", ");
	const summary = (action: Action): string => {
		switch (action.type) {
			case "Delete":
				return "Removes the message that matched";
			case "Rename":
				return "Changes their nickname to a neutral one";
			case "CreateMessage": {
				const channel = workspace.channels.find(
					entry => entry.id === action.channel_id
				);
				const place = channel
					? `#${channel.name}`
					: action.channel_id === "${message_channel_id}"
						? "the same channel"
						: "another channel";

				return "template" in action
					? `Posts a message in ${place}`
					: `Posts "${action.message_id}" in ${place}`;
			}
			case "Alert":
				return `Posts "${action.message_id}" in the Auto Moderation alerts log`;
			case "DirectMessage":
				return "template" in action
					? "Sends them a message"
					: `Sends them "${action.message_id}"`;
			case "CreateInfractions":
				return describeInfractions(action);
			case "SetRoles":
				return action.roles.length
					? `Their roles become ${roleNames(action.roles)}`
					: "Takes every role Repaint can";
			default:
				return `${action.type === "AddRoles" ? "Gives" : "Takes"} ${roleNames(action.roles)}`;
		}
	};
	const add = (type: ActionType) => {
		if (PLAIN.has(type)) {
			rows.add();
			onChange([...actions, newAction(type, kind)]);

			return;
		}

		setEditing(newAction(type, kind));
		setOpen(true);
	};

	return (
		<div className="flex flex-col gap-2">
			<Reveal isOpen={actions.length === (leaving === null ? 0 : 1)} gap={8}>
				<p className="rounded-[8px] bg-card px-4 py-3.5 text-[15.5px] text-muted-foreground">
					No actions yet. Add at least one.
				</p>
			</Reveal>
			{actions.map((action, index) => {
				const key = rows.keys[index]!;
				const info = ACTION_TYPES.find(entry => entry.type === action.type)!;

				return (
					<ItemRow
						key={key}
						icon={info.icon}
						title={info.label}
						summary={summary(action)}
						isNew={rows.isNew(key)}
						isLeaving={leaving === key}
						canEdit={!PLAIN.has(action.type)}
						onMoveUp={
							index > 0
								? () => {
										const next = [...actions];

										[next[index - 1], next[index]] = [
											next[index]!,
											next[index - 1]!
										];
										onChange(next);
									}
								: null
						}
						onEdit={() => {
							setEditing(index);
							setOpen(true);
						}}
						// A rule that does nothing makes no sense, so its last action stays.
						canRemove={kind !== "threshold" || actions.length > 1}
						onRemove={() => setLeaving(key)}
						onGone={() => {
							setLeaving(null);
							rows.remove(index);
							onChange(actions.filter((_, position) => position !== index));
						}}
					/>
				);
			})}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="secondary"
						className="w-fit gap-2 rounded-[6px]"
						disabled={actions.length >= 10 || !available.length}
					>
						<Plus aria-hidden="true" className="size-4" />
						Add an action
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="min-w-56">
					{available.map(entry => (
						<DropdownMenuItem
							key={entry.type}
							className="gap-2.5 py-2 text-[15px]"
							onSelect={() => add(entry.type)}
						>
							<entry.icon aria-hidden="true" className="size-4" />
							{entry.label}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<ActionDialog
				open={isOpen}
				onOpenChange={setOpen}
				kind={kind}
				action={typeof editing === "number" ? (actions[editing] ?? null) : editing}
				isNew={typeof editing !== "number"}
				onSave={action => {
					if (typeof editing !== "number") rows.add();
					onChange(
						typeof editing === "number"
							? actions.map((other, position) =>
									position === editing ? action : other
								)
							: [...actions, action]
					);
				}}
			/>
		</div>
	);
}

/**
 * A rule's actions in a line, such as "Mutes for 1 hour, gives roles, posts a message".
 */
export function summarizeActions(actions: readonly Action[]): string {
	const verbs: Partial<Record<ActionType, string>> = {
		Delete: "deletes the message",
		Rename: "renames them",
		CreateMessage: "posts a message",
		Alert: "alerts moderators",
		DirectMessage: "DMs them",
		AddRoles: "gives roles",
		RemoveRoles: "takes roles",
		SetRoles: "replaces their roles"
	};
	const text = actions
		.map(action =>
			action.type === "CreateInfractions"
				? describeInfractions(action).toLowerCase()
				: (verbs[action.type] ?? "")
		)
		.join(", ");

	return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The punishments an action gives, such as "Warns, then mutes for 1 hour".
 */
export function describeInfractions(action: Infractions): string {
	const parts = PUNISHMENTS.flatMap(({ key, verb }) => {
		const entry = action[key];

		if (!entry) return [];

		const duration =
			"duration" in entry && entry.duration ? durationToMs(entry.duration) : null;

		return [duration ? `${verb.toLowerCase()} for ${spell(duration)}` : verb.toLowerCase()];
	});
	const text =
		parts.length > 1
			? `${parts.slice(0, -1).join(", ")}, then ${parts.at(-1)}`
			: (parts[0] ?? "");

	return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Sets up one action. Problems show by the buttons, and it can't be saved until they're fixed.
 */
function ActionDialog({
	open,
	onOpenChange,
	kind,
	action,
	isNew,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly kind: ActionKind;
	readonly action: Action | null;
	readonly isNew: boolean;
	readonly onSave: (action: Action) => void;
}) {
	const { workspace } = useDraft();
	const variables = useAutomodVariables();
	const history = useHistory<Action | null>(action);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	// Each opening starts from the action.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(action && structuredClone(action));
			setError("");
		}
	}

	// Keeps showing the last action while the dialog fades out.
	const shown = history.value ?? action;

	if (!shown) return null;

	const info = ACTION_TYPES.find(entry => entry.type === shown.type)!;
	const set = (edit: (next: Action) => void) => {
		const next = structuredClone(shown);

		edit(next);
		history.set(next);
		setError("");
	};
	const save = () => {
		const problem = findActionProblem(shown);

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
			description={describeActionType(shown.type, kind)}
			error={error}
			saveLabel={isNew ? "Add action" : "Apply"}
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			{"template" in shown ? (
				<TemplateMessageFields
					action={shown}
					onChange={edit => set(next => edit(next as typeof shown))}
				/>
			) : shown.type === "CreateMessage" ? (
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<MessagePicker
						value={shown.message_id}
						onChange={id =>
							set(next => void ((next as typeof shown).message_id = id))
						}
					/>
					<Row title="Channel">
						<ChannelSelect
							label="Channel to post in"
							value={shown.channel_id}
							channels={workspace.channels}
							emptyLabel="Choose a channel"
							variables={[
								// Always offered, even before the variables load.
								{
									value: "${message_channel_id}",
									label: "The same channel"
								},
								...channelVariables(variables).filter(
									entry => entry.value !== "${message_channel_id}"
								)
							]}
							allowsId
							className="w-64"
							onChange={channelId =>
								set(
									next =>
										void ((next as typeof shown).channel_id =
											channelId)
								)
							}
						/>
					</Row>
					{kind === "message" ? (
						<Row
							title="Reply to the message"
							description="Post it as a reply to the message that matched."
						>
							<Switch
								checked={shown.reference_id !== null}
								aria-label="Reply to the message"
								onCheckedChange={checked =>
									set(
										next =>
											void ((next as typeof shown).reference_id =
												checked ? "${message_id}" : null)
									)
								}
							/>
						</Row>
					) : null}
					<Row title="Delete it after" description="Up to a minute.">
						<DelayInput
							label="Delete the message after"
							offLabel="Don't delete"
							maximum={60_000}
							value={shown.delete_after_ms}
							onChange={delay =>
								set(
									next =>
										void ((next as typeof shown).delete_after_ms =
											delay)
								)
							}
						/>
					</Row>
				</div>
			) : shown.type === "Alert" || shown.type === "DirectMessage" ? (
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<MessagePicker
						value={shown.message_id}
						onChange={id =>
							set(next => void ((next as typeof shown).message_id = id))
						}
					/>
				</div>
			) : shown.type === "CreateInfractions" ? (
				<InfractionsEditor
					value={shown}
					hasRunActions={kind === "threshold"}
					onChange={edit => set(next => edit(next as Infractions))}
				/>
			) : shown.type === "AddRoles" ||
			  shown.type === "RemoveRoles" ||
			  shown.type === "SetRoles" ? (
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<Labeled title="Roles" description="Up to 25.">
						<EntityPicker
							label={info.label}
							noun="role"
							value={shown.roles}
							roles={workspace.roles}
							maximum={25}
							onChange={roles =>
								set(next => void ((next as typeof shown).roles = roles))
							}
						/>
					</Labeled>
				</div>
			) : null}
		</EditorDialog>
	);
}

/**
 * What an action does, for its dialog.
 */
function describeActionType(type: ActionType, kind: ActionKind): string {
	const who = kind === "name" ? "the member whose name matched" : "the member";

	switch (type) {
		case "CreateMessage":
			return kind === "threshold"
				? "Repaint posts a message."
				: "Repaint posts one of your messages.";
		case "Alert":
			return "Repaint posts one of your messages in the Auto Moderation alerts log, set up under Logging.";
		case "DirectMessage":
			return `Repaint sends ${who} ${kind === "threshold" ? "a message" : "one of your messages"}. Members who don't accept DMs won't get it.`;
		case "CreateInfractions":
			return `Each punishment is recorded on ${who} like one from a moderator.`;
		case "AddRoles":
			return `${who.charAt(0).toUpperCase() + who.slice(1)} gets these roles.`;
		case "RemoveRoles":
			return `${who.charAt(0).toUpperCase() + who.slice(1)} loses these roles.`;
		case "SetRoles":
			return "Their roles become exactly these. With none, they lose every role Repaint can take.";
		default:
			return "";
	}
}

/**
 * Why an action can't be saved yet, or an empty string when it can.
 */
export function findActionProblem(action: Action): string {
	if ("message_id" in action && !action.message_id) return "Choose a message to send.";
	if (action.type === "CreateMessage" && !action.channel_id)
		return "Choose a channel to post in.";
	if ((action.type === "AddRoles" || action.type === "RemoveRoles") && !action.roles.length)
		return "Pick at least one role.";
	if (action.type !== "CreateInfractions") return "";

	const given = PUNISHMENTS.filter(({ key }) => action[key]);

	if (!given.length) return "Turn on at least one punishment.";
	if (action.kick && action.ban) return "Kick and ban can't both be on.";

	for (const { key, label } of given) {
		const entry = action[key]!;

		if (!entry.reason.trim()) return `Give the ${label.toLowerCase()} a reason.`;
		if (key === "mute" && !action.mute?.duration) return "Give the mute a length.";
	}

	return "";
}

/**
 * The punishments an action gives, each turned on and set up on its own.
 */
function InfractionsEditor({
	value,
	hasRunActions,
	onChange
}: {
	readonly value: Infractions;
	/** Whether each punishment can turn off the actions that follow it, as escalation rules can. */
	readonly hasRunActions: boolean;
	readonly onChange: (edit: (next: Infractions) => void) => void;
}) {
	const { draft } = useDraft();
	const notifiedByDefault = (label: string) =>
		(draft.infractions.notify_target_on as readonly string[]).includes(label);
	const turnOn = (key: PunishmentKey) =>
		onChange(next => {
			const reason = hasRunActions
				? "Reached an escalation rule."
				: "Broke an Auto Moderation rule.";
			const shared = hasRunActions
				? { reason, notify_target: null, run_actions: true }
				: { reason, notify_target: null };

			if (key === "warn") next.warn = { ...shared, duration: null };
			if (key === "mute") next.mute = { ...shared, duration: "1h" };
			if (key === "kick") {
				next.kick = shared;
				next.ban = null;
			}
			if (key === "ban") {
				next.ban = { ...shared, duration: null, delete_message_seconds: 0 };
				next.kick = null;
			}
		});

	return (
		<div className="grid gap-2">
			{PUNISHMENTS.map(({ key, label, noun }) => {
				const entry = value[key];

				return (
					<div key={key} className="rounded-[8px] bg-card px-4 py-3.5">
						<Row
							title={label}
							description={
								key === "kick" && value.ban
									? "Turning this on turns off the ban."
									: key === "ban" && value.kick
										? "Turning this on turns off the kick."
										: undefined
							}
						>
							<Switch
								checked={entry !== null}
								aria-label={label}
								onCheckedChange={checked =>
									checked
										? turnOn(key)
										: onChange(next => void (next[key] = null))
								}
							/>
						</Row>
						<Reveal isOpen={entry !== null}>
							{entry ? (
								<div className="mt-3.5 grid gap-4 border-t border-white/[0.06] pt-3.5">
									<Labeled title="Reason">
										<input
											aria-label={`${label} reason`}
											value={entry.reason}
											maxLength={1_024}
											className="h-10 w-full rounded-[5px] bg-secondary px-3 text-[15.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
											onChange={event =>
												onChange(
													next =>
														void (next[key]!.reason =
															event.target.value)
												)
											}
										/>
									</Labeled>
									{"duration" in entry ? (
										<Row
											title={
												key === "mute"
													? "Length"
													: "Expires after"
											}
											description={
												key === "mute"
													? "From a minute up to 28 days."
													: undefined
											}
										>
											<DelayInput
												label={`${noun} length`}
												offLabel={
													key === "warn"
														? "Never expires"
														: key === "ban"
															? "Permanent"
															: undefined
												}
												minimum={
													key === "mute"
														? MUTE_RANGE.minimum
														: 60_000
												}
												maximum={
													key === "mute"
														? MUTE_RANGE.maximum
														: undefined
												}
												value={
													entry.duration
														? durationToMs(entry.duration)
														: null
												}
												onChange={delay =>
													onChange(next => {
														const target = next[key] as {
															duration: string | null;
														};

														target.duration =
															delay === null
																? null
																: msToDuration(
																		delay
																	);
													})
												}
											/>
										</Row>
									) : null}
									{key === "ban" && value.ban ? (
										<Row
											title="Delete their recent messages"
											description="Discord allows up to 7 days."
										>
											<DelayInput
												label="Delete messages from the last"
												offLabel="Don't delete"
												maximum={604_800_000}
												value={
													value.ban.delete_message_seconds
														? value.ban
																.delete_message_seconds *
															1_000
														: null
												}
												onChange={delay =>
													onChange(
														next =>
															void (next.ban!.delete_message_seconds =
																delay === null
																	? 0
																	: Math.round(
																			delay /
																				1_000
																		))
													)
												}
											/>
										</Row>
									) : null}
									<Row title="DM the member">
										<Select
											label={`DM the member about the ${noun.toLowerCase()}`}
											value={
												entry.notify_target === null
													? "default"
													: String(entry.notify_target)
											}
											options={[
												{
													value: "default",
													label: notifiedByDefault(label)
														? "As usual: yes"
														: "As usual: no"
												},
												{ value: "true", label: "Yes" },
												{ value: "false", label: "No" }
											]}
											className="w-44"
											onChange={choice =>
												onChange(
													next =>
														void (next[
															key
														]!.notify_target =
															choice === "default"
																? null
																: choice === "true")
												)
											}
										/>
									</Row>
									{"run_actions" in entry ? (
										<Row
											title={`Run the ${label} actions`}
											description={`The actions set up for every ${noun.toLowerCase()} under Extra steps.`}
										>
											<Switch
												checked={entry.run_actions}
												aria-label={`Run the ${label} actions`}
												onCheckedChange={checked =>
													onChange(next => {
														const target = next[key] as {
															run_actions: boolean;
														};

														target.run_actions = checked;
													})
												}
											/>
										</Row>
									) : null}
								</div>
							) : null}
						</Reveal>
					</div>
				);
			})}
		</div>
	);
}

/**
 * A message written in the action itself, as escalation rules' are, and where it's posted.
 */
function TemplateMessageFields({
	action,
	onChange
}: {
	readonly action: Extract<Action, { template: unknown }>;
	readonly onChange: (edit: (next: Extract<Action, { template: unknown }>) => void) => void;
}) {
	const { workspace } = useDraft();
	const variables = useThresholdVariables();

	return (
		<div className="grid gap-5 rounded-[8px] bg-card p-4">
			{action.type === "CreateMessage" ? (
				<Row title="Channel">
					<ChannelSelect
						label="Channel to post in"
						value={action.channel_id}
						channels={workspace.channels}
						emptyLabel="Choose a channel"
						variables={channelVariables(variables)}
						allowsId
						className="w-64"
						onChange={channelId =>
							onChange(
								next =>
									void ((next as typeof action).channel_id = channelId)
							)
						}
					/>
				</Row>
			) : null}
			<MessageField
				label="Message"
				value={action.template}
				variables={variables ?? {}}
				onChange={template =>
					onChange(next => void (next.template = template as typeof action.template))
				}
			/>
			{action.type === "CreateMessage" ? (
				<Row title="Delete it after" description="Up to a minute.">
					<DelayInput
						label="Delete the message after"
						offLabel="Don't delete"
						maximum={60_000}
						value={action.delete_after_ms}
						onChange={delay =>
							onChange(
								next =>
									void ((next as typeof action).delete_after_ms = delay)
							)
						}
					/>
				</Row>
			) : null}
		</div>
	);
}

let thresholdVariablesRequest: Promise<ResponseVariableDefinitions> | null = null;

/**
 * The variables an escalation rule's message can use, loaded once for the whole page.
 */
function useThresholdVariables(): ResponseVariableDefinitions | null {
	const load = useServerFn(loadThresholdMessageVariables);
	const [variables, setVariables] = useState<ResponseVariableDefinitions | null>(null);

	useEffect(() => {
		let isCurrent = true;

		thresholdVariablesRequest ??= load().catch(error => {
			thresholdVariablesRequest = null;
			throw error;
		});
		void thresholdVariablesRequest.then(
			next => isCurrent && setVariables(next),
			() => undefined
		);

		return () => {
			isCurrent = false;
		};
	}, [load]);

	return variables;
}

/**
 * Picks one of the server's automod messages, or writes a new one.
 */
function MessagePicker({
	value,
	onChange
}: {
	readonly value: string;
	readonly onChange: (id: string) => void;
}) {
	const { draft, update } = useDraft();
	const messages = draft.automod.messages;
	const [isWriting, setWriting] = useState(false);

	return (
		<Labeled
			title="Message"
			description={
				messages.length
					? "One of your messages. The same message can be used by many rules."
					: "You don't have any messages yet. Write one to use it here."
			}
		>
			<div className="flex flex-wrap items-center gap-2">
				{messages.length ? (
					<Select
						label="Message"
						value={value}
						options={[
							{ value: "", label: "Choose a message" },
							...messages.map(message => ({
								value: message.id,
								label: message.id
							}))
						]}
						className="w-64"
						onChange={onChange}
					/>
				) : null}
				<Button
					variant="secondary"
					className="gap-2 rounded-[6px]"
					onClick={() => setWriting(true)}
				>
					<Plus aria-hidden="true" className="size-4" />
					Write a new message
				</Button>
			</div>
			<MessageDialog
				open={isWriting}
				onOpenChange={setWriting}
				index={null}
				onSave={message => {
					update(config => void config.automod.messages.push(message));
					onChange(message.id);
				}}
			/>
		</Labeled>
	);
}

/**
 * Writes or changes one automod message. Renaming one updates every rule that sends it.
 */
export function MessageDialog({
	open,
	onOpenChange,
	index,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	/** The message being changed, or null to write one. */
	readonly index: number | null;
	readonly onSave: (message: AutomodMessage) => void;
}) {
	const { workspace, draft } = useDraft();
	const variables = useAutomodVariables();
	const messages = draft.automod.messages;
	const history = useHistory<AutomodMessage>({ id: "", template: { content: "" } });
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");
	const limit = workspace.limits.automod_messages;

	// Each opening starts from the message, or a new one.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(
				index === null
					? {
							id: "",
							template: {
								content: "${target_mention}, your message was removed: it broke **${automod_rule_name}**."
							}
						}
					: structuredClone(messages[index]!)
			);
			setError("");
		}
	}

	const message = history.value;
	const save = () => {
		const content = message.template as { content?: unknown; embeds?: unknown[] };

		if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(message.id))
			return setError(
				"Name it with lowercase letters, digits, - or _, starting with a letter or digit."
			);
		if (messages.some((other, position) => position !== index && other.id === message.id))
			return setError(`You already have a message named "${message.id}".`);
		if (
			!(typeof content.content === "string" && content.content.trim()) &&
			!content.embeds?.length
		)
			return setError("Write the message.");

		onSave(message);
		onOpenChange(false);
	};

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={MessageSquare}
			title={index === null ? "Write a message" : (messages[index]?.id ?? "Message")}
			description={`Rules send it when they act. Your plan keeps up to ${limit} messages working.`}
			error={error}
			saveLabel={index === null ? "Save message" : "Apply"}
			size="lg"
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				<Labeled
					title="Name"
					description="Rules pick it by this name, such as invite-warning."
				>
					<input
						aria-label="Message name"
						value={message.id}
						maxLength={64}
						spellCheck={false}
						autoComplete="off"
						placeholder="invite-warning"
						className="h-10 w-full rounded-[5px] bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
						onChange={event => {
							history.set({
								...message,
								id: event.target.value.toLowerCase().replace(/\s+/g, "-")
							});
							setError("");
						}}
					/>
				</Labeled>
				<MessageField
					label="Message"
					value={message.template}
					variables={variables ?? {}}
					onChange={template => {
						history.set({
							...message,
							template: template as AutomodMessage["template"]
						});
						setError("");
					}}
				/>
			</div>
		</EditorDialog>
	);
}

let variablesRequest: Promise<ResponseVariableDefinitions> | null = null;

/**
 * The variables an automod message can use, loaded once for the whole page.
 */
export function useAutomodVariables(): ResponseVariableDefinitions | null {
	const load = useServerFn(loadAutomodMessageVariables);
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

/**
 * The server's automod messages, which rules send when they act.
 */
export function MessagesSection() {
	const { workspace, draft, update } = useDraft();
	const messages = draft.automod.messages;
	const rows = useRowKeys(messages.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [isOpen, setOpen] = useState(false);
	const [notice, setNotice] = useState("");
	const limit = workspace.limits.automod_messages;
	const rules = [
		...draft.automod.rules,
		...draft.automod.native_rules,
		...draft.automod.name_rules
	];
	const usersOf = (id: string) =>
		rules.filter(rule =>
			(rule.actions as readonly Action[]).some(
				action => "message_id" in action && action.message_id === id
			)
		).length;
	const open = (index: number | null) => {
		setEditing(index);
		setOpen(true);
		setNotice("");
	};

	return (
		<SettingSection
			label="Your messages"
			note={
				notice ||
				`Rules send these when they act. Your plan keeps up to ${limit} working.`
			}
		>
			<Reveal isOpen={messages.length === (leaving === null ? 0 : 1)} gap={8}>
				<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
					No messages yet. Write one here, or while adding an action that sends one.
				</p>
			</Reveal>
			{messages.map((message, index) => {
				const key = rows.keys[index]!;
				const users = usersOf(message.id);

				return (
					<ItemRow
						key={key}
						icon={MessageSquare}
						title={message.id}
						summary={`${index >= limit ? "Paused: over your plan's limit. " : ""}${users ? `Sent by ${users === 1 ? "1 rule" : `${users} rules`}` : "Not sent by any rule yet"}`}
						isDimmed={index >= limit}
						isNew={rows.isNew(key)}
						isLeaving={leaving === key}
						onEdit={() => open(index)}
						onRemove={() =>
							users
								? setNotice(
										`"${message.id}" is still sent by ${users === 1 ? "a rule" : `${users} rules`}. Change those actions first.`
									)
								: setLeaving(key)
						}
						onGone={() => {
							setLeaving(null);
							rows.remove(index);
							update(config => void config.automod.messages.splice(index, 1));
						}}
					/>
				);
			})}
			<Button
				variant="secondary"
				className="w-fit gap-2 rounded-[6px]"
				disabled={messages.length >= 250}
				onClick={() => open(null)}
			>
				<Plus aria-hidden="true" className="size-4" />
				Write a message
			</Button>
			<MessageDialog
				open={isOpen}
				onOpenChange={setOpen}
				index={editing}
				onSave={message => {
					if (editing === null) rows.add();
					update(config => {
						const automod = config.automod;

						if (editing === null) return void automod.messages.push(message);

						const before = automod.messages[editing]!.id;

						automod.messages[editing] = message;
						// Renaming keeps every rule that sends it pointing at it.
						for (const rule of [
							...automod.rules,
							...automod.native_rules,
							...automod.name_rules
						])
							for (const action of rule.actions as Action[])
								if ("message_id" in action && action.message_id === before)
									action.message_id = message.id;
					});
				}}
			/>
		</SettingSection>
	);
}
