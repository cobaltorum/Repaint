import type { AutomodNameRule, AutomodRule, AutomodTrigger, DictionaryType } from "@repaint/config";
import { tierLimit, type TierId } from "@repaint/config/tiers";
import {
	AtSign,
	CaseUpper,
	Copy,
	FileText,
	Link,
	ListChecks,
	MessagesSquare,
	Paperclip,
	Plus,
	Regex,
	Ruler,
	Type,
	UserRound,
	type LucideIcon
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Reveal } from "@/components/message-editor/Parts";
import { CountInput, DelayInput, spell } from "@/components/settings/Inputs";
import { EntityPicker } from "@/components/settings/Pickers";
import { SettingSection } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { useRowKeys } from "@/lib/Rows";
import { Select } from "@/pages/commands/editor/Fields";
import { Labeled } from "@/pages/moderation/Shared";
import { ActionList, findActionProblem, type Action } from "./Actions";
import { DICTIONARY_TYPES, DictionaryDialog } from "./Dictionaries";
import { DisguiseRows, EditorDialog, ItemRow, Row, useDictionaries } from "./Shared";

/**
 * Which list a rule belongs to: rules that check messages, or rules that check names.
 */
export type RuleKind = "message" | "name";

type Rule = AutomodRule | AutomodNameRule;

type Trigger = AutomodTrigger;

type TriggerType = Trigger["type"];

/** The most triggers all rules can have together. */
const TRIGGER_BUDGET = 100;

/** The most spam triggers all rules can have together, since each keeps counts as it runs. */
const SPAM_BUDGET = 8;

const SPAM = new Set<TriggerType>(["MessageSpam", "DuplicateSpam", "AttachmentSpam"]);

/**
 * Every trigger, what it's called, and whether name rules can use it.
 */
const TRIGGER_TYPES: readonly {
	readonly type: TriggerType;
	readonly label: string;
	readonly icon: LucideIcon;
	readonly forNames: boolean;
}[] = [
	{ type: "Words", label: "Words", icon: Type, forNames: true },
	{ type: "Regex", label: "Patterns", icon: Regex, forNames: true },
	{ type: "Links", label: "Links", icon: Link, forNames: false },
	{ type: "Mentions", label: "Too many mentions", icon: AtSign, forNames: false },
	{ type: "MessageSpam", label: "Message spam", icon: MessagesSquare, forNames: false },
	{ type: "DuplicateSpam", label: "Repeated messages", icon: Copy, forNames: false },
	{ type: "AttachmentSpam", label: "Attachment spam", icon: Paperclip, forNames: false },
	{ type: "Caps", label: "Too many capitals", icon: CaseUpper, forNames: false },
	{ type: "MessageLength", label: "Long messages", icon: Ruler, forNames: false },
	{ type: "Content", label: "Channel content", icon: FileText, forNames: false }
];

const DISGUISES_OFF = {
	confusables: false,
	hidden_characters: false,
	leetspeak: false,
	spaced_letters: false
};

/**
 * A new trigger of a type, with the schema's defaults.
 */
function newTrigger(type: TriggerType): Trigger {
	switch (type) {
		case "Words":
			return {
				type,
				word_dictionaries: [],
				match: "Contains",
				case_sensitive: false,
				normalize: true,
				...DISGUISES_OFF
			};
		case "Regex":
			return {
				type,
				pattern_dictionaries: [],
				case_sensitive: false,
				normalize: true,
				...DISGUISES_OFF
			};
		case "Links":
			return { type, mode: "Block", domain_dictionaries: [], include_subdomains: true };
		case "Mentions":
			return {
				type,
				maximum: 5,
				count_roles: true,
				count_everyone: true,
				count_duplicates: false
			};
		case "MessageSpam":
			return { type, amount: 5, within_ms: 5_000 };
		case "DuplicateSpam":
			return { type, amount: 3, within_ms: 30_000, case_sensitive: false };
		case "AttachmentSpam":
			return { type, amount: 5, within_ms: 10_000 };
		case "Caps":
			return { type, percentage: 70, minimum_characters: 10 };
		case "MessageLength":
			return { type, maximum: 2_000 };
		case "Content":
			return { type, allow: ["Text"] };
	}
}

/**
 * The list a trigger's dictionaries come from, for triggers that use them.
 */
function dictionaryField(trigger: Trigger): {
	key: "word_dictionaries" | "pattern_dictionaries" | "domain_dictionaries";
	type: DictionaryType;
} | null {
	if (trigger.type === "Words") return { key: "word_dictionaries", type: "Words" };
	if (trigger.type === "Regex") return { key: "pattern_dictionaries", type: "Patterns" };
	if (trigger.type === "Links") return { key: "domain_dictionaries", type: "Domains" };

	return null;
}

/**
 * The rules of one kind as rows, in the order they're checked. A rule past the plan's limit is
 * kept but paused.
 */
export function RuleList({ kind }: { readonly kind: RuleKind }) {
	const { workspace, draft, update } = useDraft();
	const list = kind === "message" ? "rules" : "name_rules";
	const rules: readonly Rule[] = draft.automod[list];
	const rows = useRowKeys(rules.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [isOpen, setOpen] = useState(false);
	const limit = tierLimit(
		kind === "message" ? "automod_rules" : "automod_name_rules",
		workspace.tier as TierId
	);
	const noun = kind === "message" ? "message rule" : "name rule";
	const open = (index: number | null) => {
		setEditing(index);
		setOpen(true);
	};
	// The first rule is checked first, so it gets the highest priority.
	const renumber = (next: Rule[]) =>
		next.map((rule, position) => ({ ...rule, priority: next.length - position }));
	const write = (next: Rule[]) =>
		update(config => {
			if (kind === "message") config.automod.rules = renumber(next) as AutomodRule[];
			else config.automod.name_rules = renumber(next) as AutomodNameRule[];
		});

	return (
		<>
			<Reveal isOpen={!rules.length} gap={8}>
				<p className="rounded-[10px] bg-card px-5 py-4 text-[15.5px] text-muted-foreground">
					{kind === "message"
						? "No message rules yet. Add one to check messages for words, links, spam and more."
						: "No name rules yet. Add one to check names as members join or change them."}
				</p>
			</Reveal>
			{rules.map((rule, index) => {
				const key = rows.keys[index]!;
				const isPaused = index >= limit;

				return (
					<ItemRow
						key={key}
						icon={kind === "message" ? ListChecks : UserRound}
						title={rule.name}
						summary={
							isPaused
								? "Paused: over your plan's limit"
								: !rule.enabled
									? "Off"
									: `Looks for ${describeTriggers(rule).toLowerCase()}, then takes ${rule.actions.length === 1 ? "1 action" : `${rule.actions.length} actions`}`
						}
						isDimmed={isPaused || !rule.enabled}
						isNew={rows.isNew(key)}
						isLeaving={leaving === key}
						control={
							<Switch
								checked={rule.enabled}
								aria-label={`${rule.name} on`}
								className="mr-1"
								onCheckedChange={checked =>
									write(
										rules.map((other, position) =>
											position === index
												? { ...other, enabled: checked }
												: other
										) as Rule[]
									)
								}
							/>
						}
						onMoveUp={
							index > 0
								? () => {
										const next = [...rules];

										[next[index - 1], next[index]] = [
											next[index]!,
											next[index - 1]!
										];
										write(next);
									}
								: null
						}
						onEdit={() => open(index)}
						onRemove={() => setLeaving(key)}
						onGone={() => {
							setLeaving(null);
							rows.remove(index);
							write(rules.filter((_, position) => position !== index));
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
				Add a {noun}
			</Button>
			<RuleDialog
				open={isOpen}
				onOpenChange={setOpen}
				kind={kind}
				index={editing}
				onSave={rule => {
					if (editing === null) rows.add();
					write(
						editing === null
							? [...rules, rule]
							: rules.map((other, position) =>
									position === editing ? rule : other
								)
					);
				}}
			/>
		</>
	);
}

/**
 * What a rule looks for, such as "Words or links".
 */
function describeTriggers(rule: Rule): string {
	const labels = [
		...new Set(
			rule.triggers.map(
				trigger =>
					TRIGGER_TYPES.find(entry => entry.type === trigger.type)?.label ??
					trigger.type
			)
		)
	];
	const joiner = rule.match === "All" ? " and " : " or ";
	const text =
		labels.length > 1
			? `${labels.slice(0, -1).join(", ")}${joiner}${labels.at(-1)!.toLowerCase()}`
			: (labels[0] ?? "Nothing");

	return text.charAt(0) + text.slice(1).toLowerCase();
}

/**
 * Makes an ID for a new rule from its name, one no other rule has.
 */
function newRuleId(name: string, taken: ReadonlySet<string>): string {
	const base =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 56) || "rule";
	let id = base;

	for (let suffix = 2; taken.has(id); suffix++) id = `${base}-${suffix}`;

	return id;
}

/**
 * Sets up one rule: what it looks for, what it does, and who it covers.
 */
function RuleDialog({
	open,
	onOpenChange,
	kind,
	index,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly kind: RuleKind;
	/** The rule being changed, or null to add one. */
	readonly index: number | null;
	readonly onSave: (rule: Rule) => void;
}) {
	const { workspace, draft } = useDraft();
	const list = kind === "message" ? draft.automod.rules : draft.automod.name_rules;
	const history = useHistory<Rule | null>(null);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");

	// Each opening starts from the rule, or a new one.
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(
				index === null
					? kind === "message"
						? {
								id: "",
								name: "",
								enabled: true,
								priority: 0,
								match: "Any",
								stop_processing: true,
								affects_webhooks: false,
								affects_administrators: false,
								cooldown_ms: 0,
								scope: {
									include_channels: [],
									exclude_channels: [],
									include_roles: [],
									exclude_roles: [],
									include_users: [],
									exclude_users: []
								},
								triggers: [],
								actions: []
							}
						: {
								id: "",
								name: "",
								enabled: true,
								priority: 0,
								match: "Any",
								stop_processing: true,
								affects_administrators: false,
								scope: {
									include_roles: [],
									exclude_roles: [],
									include_users: [],
									exclude_users: []
								},
								triggers: [],
								actions: []
							}
					: structuredClone(list[index]!)
			);
			setError("");
		}
	}

	const rule = history.value;

	if (!rule) return null;

	const set = (edit: (next: Rule) => void) => {
		const next = structuredClone(rule);

		edit(next);
		history.set(next);
		setError("");
	};
	// Triggers count toward budgets shared by every rule, so this rule's saved ones are left out.
	const others = [...draft.automod.rules, ...draft.automod.name_rules].filter(
		other => !(index !== null && other === list[index])
	);
	const otherTriggers = others.flatMap(other => other.triggers as readonly Trigger[]);
	const triggerRoom = TRIGGER_BUDGET - otherTriggers.length;
	const spamRoom = SPAM_BUDGET - otherTriggers.filter(trigger => SPAM.has(trigger.type)).length;
	const save = () => {
		const name = rule.name.trim();

		if (!name) return setError("Name the rule.");
		if (!rule.triggers.length) return setError("Add at least one thing to look for.");
		if (rule.triggers.length > triggerRoom)
			return setError(`All rules together can look for up to ${TRIGGER_BUDGET} things.`);
		if (rule.triggers.filter(trigger => SPAM.has(trigger.type)).length > spamRoom)
			return setError(`All rules together can have up to ${SPAM_BUDGET} spam checks.`);
		if (!rule.actions.length) return setError("Add at least one action.");

		for (const trigger of rule.triggers as readonly Trigger[]) {
			const field = dictionaryField(trigger);

			if (field && !((trigger as Record<string, unknown>)[field.key] as string[]).length)
				return setError(
					`Pick a dictionary for ${TRIGGER_TYPES.find(entry => entry.type === trigger.type)!.label.toLowerCase()}.`
				);
		}
		for (const action of rule.actions as readonly Action[]) {
			const problem = findActionProblem(action);

			if (problem) return setError(problem);
		}

		const taken = new Set(
			[...draft.automod.rules, ...draft.automod.name_rules]
				.filter(other => !(index !== null && other === list[index]))
				.map(other => other.id)
		);

		onSave({ ...rule, name, id: rule.id || newRuleId(name, taken) });
		onOpenChange(false);
	};
	const scope = rule.scope as AutomodRule["scope"];
	const picker = (
		key: keyof AutomodRule["scope"],
		title: string,
		description: string,
		noun: "channel" | "role" | "user"
	) => (
		<Labeled title={title} description={description}>
			<EntityPicker
				label={title}
				noun={noun}
				value={scope[key]}
				roles={workspace.roles}
				channels={workspace.channels}
				onChange={ids =>
					set(next => void ((next.scope as AutomodRule["scope"])[key] = ids))
				}
			/>
		</Labeled>
	);

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={kind === "message" ? ListChecks : UserRound}
			title={index === null ? `Add a ${kind} rule` : list[index]?.name || "Rule"}
			description={
				kind === "message"
					? "Checks each message as it's sent or edited."
					: "Checks usernames, display names and nicknames as members join or change them."
			}
			error={error}
			saveLabel={index === null ? "Add rule" : "Apply"}
			size="lg"
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				<Labeled title="Name">
					<input
						aria-label="Rule name"
						value={rule.name}
						maxLength={100}
						placeholder={
							kind === "message"
								? "Such as Invite links"
								: "Such as Impersonation"
						}
						autoComplete="off"
						className="h-10 w-full rounded-[5px] bg-secondary px-3 text-[15.5px] outline-none placeholder:text-subtle focus-visible:ring-2 focus-visible:ring-ring"
						onChange={event => set(next => void (next.name = event.target.value))}
					/>
				</Labeled>
			</div>

			<DialogPart
				title="Looks for"
				aside={
					<Select
						label="How many must match"
						value={rule.match}
						options={[
							{ value: "Any", label: "Any of these" },
							{ value: "All", label: "All of these" }
						]}
						className="w-40"
						onChange={value =>
							set(next => void (next.match = value as Rule["match"]))
						}
					/>
				}
			>
				<TriggerList
					kind={kind}
					triggers={rule.triggers as readonly Trigger[]}
					room={triggerRoom}
					spamRoom={spamRoom}
					onChange={triggers =>
						set(next => void (next.triggers = triggers as Rule["triggers"]))
					}
				/>
			</DialogPart>

			<DialogPart title="Then">
				<ActionList
					kind={kind}
					actions={rule.actions as readonly Action[]}
					onChange={actions =>
						set(next => void (next.actions = actions as Rule["actions"]))
					}
				/>
			</DialogPart>

			<DialogPart title="Who it covers">
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<div className="grid grid-cols-2 gap-5 max-sm:grid-cols-1">
						{kind === "message"
							? picker(
									"include_channels",
									"Only in",
									"Leave empty for every channel.",
									"channel"
								)
							: null}
						{kind === "message"
							? picker(
									"exclude_channels",
									"Never in",
									"Picking a category covers its channels.",
									"channel"
								)
							: null}
						{picker(
							"include_roles",
							"Only members with",
							"Leave empty for everyone.",
							"role"
						)}
						{picker(
							"exclude_roles",
							"Never members with",
							"These roles skip the rule.",
							"role"
						)}
						{picker("include_users", "Only these members", "By user ID.", "user")}
						{picker(
							"exclude_users",
							"Never these members",
							"By user ID.",
							"user"
						)}
					</div>
					<Row
						title="Check administrators"
						description="Members with Administrator are skipped unless this is on."
					>
						<Switch
							checked={rule.affects_administrators}
							aria-label="Check administrators"
							onCheckedChange={checked =>
								set(next => void (next.affects_administrators = checked))
							}
						/>
					</Row>
					{"affects_webhooks" in rule ? (
						<Row
							title="Check webhooks"
							description="Messages from webhooks are skipped unless this is on."
						>
							<Switch
								checked={rule.affects_webhooks}
								aria-label="Check webhooks"
								onCheckedChange={checked =>
									set(
										next =>
											void ((
												next as AutomodRule
											).affects_webhooks = checked)
									)
								}
							/>
						</Row>
					) : null}
				</div>
			</DialogPart>

			<DialogPart title="When it matches">
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<Row
						title="Stop here"
						description="Rules further down the list aren't checked for this one."
					>
						<Switch
							checked={rule.stop_processing}
							aria-label="Stop here"
							onCheckedChange={checked =>
								set(next => void (next.stop_processing = checked))
							}
						/>
					</Row>
					{"cooldown_ms" in rule ? (
						<Row
							title="Cooldown"
							description="After it acts on a member, it waits this long before acting on them again."
						>
							<DelayInput
								label="Cooldown"
								offLabel="No cooldown"
								maximum={86_400_000}
								value={rule.cooldown_ms || null}
								onChange={delay =>
									set(
										next =>
											void ((next as AutomodRule).cooldown_ms =
												delay ?? 0)
									)
								}
							/>
						</Row>
					) : null}
				</div>
			</DialogPart>
		</EditorDialog>
	);
}

/**
 * A titled part of a rule's dialog.
 */
function DialogPart({
	title,
	aside,
	children
}: {
	readonly title: string;
	readonly aside?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<section className="mt-3 grid gap-2.5">
			<div className="flex min-h-10 items-center justify-between gap-4">
				<h3 className="ml-1 text-[15px] font-bold tracking-[0.05em] text-muted-foreground uppercase">
					{title}
				</h3>
				{aside}
			</div>
			{children}
		</section>
	);
}

/**
 * What a rule looks for, as rows. Each is set up in a dialog.
 */
function TriggerList({
	kind,
	triggers,
	room,
	spamRoom,
	onChange
}: {
	readonly kind: RuleKind;
	readonly triggers: readonly Trigger[];
	/** How many more triggers all rules can have. */
	readonly room: number;
	/** How many more spam triggers all rules can have. */
	readonly spamRoom: number;
	readonly onChange: (triggers: Trigger[]) => void;
}) {
	const { draft } = useDraft();
	const rows = useRowKeys(triggers.length);
	const [leaving, setLeaving] = useState<number | null>(null);
	const [editing, setEditing] = useState<number | Trigger | null>(null);
	const [isOpen, setOpen] = useState(false);
	const spamUsed = triggers.filter(trigger => SPAM.has(trigger.type)).length;
	const available = TRIGGER_TYPES.filter(
		entry =>
			(kind === "message" || entry.forNames) &&
			(!SPAM.has(entry.type) || spamUsed < spamRoom)
	);
	const names = (ids: readonly string[]) =>
		ids
			.map(
				id =>
					draft.dictionaries.find(dictionary => dictionary.id === id)?.name ??
					"a missing dictionary"
			)
			.join(", ");

	return (
		<div className="flex flex-col gap-2">
			<Reveal isOpen={!triggers.length} gap={8}>
				<p className="rounded-[8px] bg-card px-4 py-3.5 text-[15.5px] text-muted-foreground">
					Nothing yet. Add what the rule should look for.
				</p>
			</Reveal>
			{triggers.map((trigger, index) => {
				const key = rows.keys[index]!;
				const info = TRIGGER_TYPES.find(entry => entry.type === trigger.type)!;

				return (
					<ItemRow
						key={key}
						icon={info.icon}
						title={info.label}
						summary={describeTrigger(trigger, names)}
						isNew={rows.isNew(key)}
						isLeaving={leaving === key}
						onEdit={() => {
							setEditing(index);
							setOpen(true);
						}}
						onRemove={() => setLeaving(key)}
						onGone={() => {
							setLeaving(null);
							rows.remove(index);
							onChange(triggers.filter((_, position) => position !== index));
						}}
					/>
				);
			})}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="secondary"
						className="w-fit gap-2 rounded-[6px]"
						disabled={triggers.length >= Math.min(10, room)}
					>
						<Plus aria-hidden="true" className="size-4" />
						Look for something
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="min-w-56">
					{available.map(entry => (
						<DropdownMenuItem
							key={entry.type}
							className="gap-2.5 py-2 text-[15px]"
							onSelect={() => {
								setEditing(newTrigger(entry.type));
								setOpen(true);
							}}
						>
							<entry.icon aria-hidden="true" className="size-4" />
							{entry.label}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<TriggerDialog
				open={isOpen}
				onOpenChange={setOpen}
				kind={kind}
				trigger={typeof editing === "number" ? (triggers[editing] ?? null) : editing}
				isNew={typeof editing !== "number"}
				onSave={trigger => {
					if (typeof editing !== "number") rows.add();
					onChange(
						typeof editing === "number"
							? triggers.map((other, position) =>
									position === editing ? trigger : other
								)
							: [...triggers, trigger]
					);
				}}
			/>
		</div>
	);
}

/**
 * What a trigger looks for, in a line.
 */
function describeTrigger(trigger: Trigger, names: (ids: readonly string[]) => string): string {
	switch (trigger.type) {
		case "Words":
			return `${trigger.match === "Exact" ? "Text that's exactly an entry in" : trigger.match === "WholeWord" ? "Whole words in" : "Words in"} ${names(trigger.word_dictionaries)}`;
		case "Regex":
			return `Text matching a pattern in ${names(trigger.pattern_dictionaries)}`;
		case "Links":
			return `Links to ${trigger.mode === "Block" ? "domains in" : "domains not in"} ${names(trigger.domain_dictionaries)}`;
		case "Mentions":
			return `More than ${trigger.maximum} mentions in a message`;
		case "MessageSpam":
			return `${trigger.amount} messages within ${spell(trigger.within_ms)}`;
		case "DuplicateSpam":
			return `The same message ${trigger.amount} times within ${spell(trigger.within_ms)}`;
		case "AttachmentSpam":
			return `${trigger.amount} attachments within ${spell(trigger.within_ms)}`;
		case "Caps":
			return `${trigger.percentage}% capitals or more`;
		case "MessageLength":
			return `Longer than ${trigger.maximum.toLocaleString("en")} characters`;
		case "Content":
			return `Anything but ${trigger.allow.map(kind => kind.toLowerCase()).join(", ")}`;
	}
}

/** What a channel can allow, for Channel content. */
const CONTENT_KINDS = [
	["Text", "Text"],
	["Links", "Links"],
	["Attachments", "Attachments"],
	["Embeds", "Embeds"]
] as const;

/**
 * Sets up one trigger.
 */
function TriggerDialog({
	open,
	onOpenChange,
	kind,
	trigger,
	isNew,
	onSave
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly kind: RuleKind;
	readonly trigger: Trigger | null;
	readonly isNew: boolean;
	readonly onSave: (trigger: Trigger) => void;
}) {
	const { update } = useDraft();
	const history = useHistory<Trigger | null>(trigger);
	const [wasOpen, setWasOpen] = useState(false);
	const [error, setError] = useState("");
	const [isMaking, setMaking] = useState(false);

	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			history.reset(trigger && structuredClone(trigger));
			setError("");
		}
	}

	const shown = history.value ?? trigger;
	const field = shown ? dictionaryField(shown) : null;
	const dictionaries = useDictionaries(field?.type ?? "Words");

	if (!shown) return null;

	const info = TRIGGER_TYPES.find(entry => entry.type === shown.type)!;
	const set = (edit: (next: Trigger) => void) => {
		const next = structuredClone(shown);

		edit(next);
		history.set(next);
		setError("");
	};
	// The trigger's own fields, read loosely: each type only shows the ones it has.
	const value = shown as Trigger & Record<string, unknown>;
	const setField = (key: string, fieldValue: unknown) =>
		set(next => void ((next as Record<string, unknown>)[key] = fieldValue));
	const save = () => {
		if (field && !(value[field.key] as string[]).length)
			return setError(
				`Pick at least one ${DICTIONARY_TYPES[field.type].label.toLowerCase()} dictionary.`
			);

		onSave(shown);
		onOpenChange(false);
	};
	const count = (
		key: string,
		label: string,
		minimum: number,
		maximum: number,
		description?: string
	) => (
		<Row title={label} description={description}>
			<CountInput
				label={label}
				value={value[key] as number}
				minimum={minimum}
				maximum={maximum}
				onChange={next => setField(key, next)}
			/>
		</Row>
	);
	const toggle = (key: string, label: string, description?: string) => (
		<Row title={label} description={description}>
			<Switch
				checked={value[key] as boolean}
				aria-label={label}
				onCheckedChange={checked => setField(key, checked)}
			/>
		</Row>
	);
	const within = (
		<Row title="Within" description="Up to an hour.">
			<DelayInput
				label="Within"
				value={value.within_ms as number}
				maximum={3_600_000}
				onChange={delay => delay !== null && setField("within_ms", delay)}
			/>
		</Row>
	);

	return (
		<EditorDialog
			open={open}
			onOpenChange={onOpenChange}
			icon={info.icon}
			title={info.label}
			description={describeTriggerType(shown.type, kind)}
			error={error}
			saveLabel={isNew ? "Add" : "Apply"}
			onSave={save}
			onKeyDown={undoKeys(history)}
		>
			<div className="grid gap-5 rounded-[8px] bg-card p-4">
				{field ? (
					<Labeled
						title={
							shown.type === "Links"
								? "Domains"
								: DICTIONARY_TYPES[field.type].label
						}
						description={
							dictionaries.length
								? "The dictionaries to check against."
								: `You don't have a ${DICTIONARY_TYPES[field.type].label.toLowerCase()} dictionary yet. Make one here.`
						}
					>
						<div className="flex flex-wrap items-center gap-2">
							<EntityPicker
								label={`${DICTIONARY_TYPES[field.type].label} dictionaries`}
								noun="dictionary"
								value={value[field.key] as string[]}
								dictionaries={dictionaries}
								maximum={25}
								onChange={ids => setField(field.key, ids)}
							/>
							<Button
								variant="secondary"
								className="h-9 gap-2 rounded-[5px]"
								onClick={() => setMaking(true)}
							>
								<Plus aria-hidden="true" className="size-4" />
								New dictionary
							</Button>
						</div>
						<DictionaryDialog
							open={isMaking}
							onOpenChange={setMaking}
							dictionary={null}
							type={field.type}
							onSave={dictionary => {
								update(config => void config.dictionaries.push(dictionary));
								setField(field.key, [
									...(value[field.key] as string[]),
									dictionary.id
								]);
							}}
						/>
					</Labeled>
				) : null}

				{shown.type === "Words" ? (
					<Row title="Match">
						<Select
							label="Match"
							value={shown.match}
							options={[
								{ value: "Contains", label: "Anywhere in the text" },
								{ value: "WholeWord", label: "Whole words only" },
								{ value: "Exact", label: "The whole text exactly" }
							]}
							className="w-56"
							onChange={next => setField("match", next)}
						/>
					</Row>
				) : null}
				{shown.type === "Links" ? (
					<>
						<Row title="These domains are">
							<Select
								label="These domains are"
								value={shown.mode}
								options={[
									{ value: "Block", label: "Blocked" },
									{ value: "Allow", label: "The only ones allowed" }
								]}
								className="w-56"
								onChange={next => setField("mode", next)}
							/>
						</Row>
						{toggle(
							"include_subdomains",
							"Include subdomains",
							"example.com also covers www.example.com."
						)}
					</>
				) : null}
				{shown.type === "Mentions" ? (
					<>
						{count(
							"maximum",
							"Most mentions allowed",
							0,
							100,
							"A message with more matches."
						)}
						{toggle("count_roles", "Count role mentions")}
						{toggle("count_everyone", "Count @everyone and @here")}
						{toggle(
							"count_duplicates",
							"Count the same person twice",
							"Otherwise each person counts once."
						)}
					</>
				) : null}
				{shown.type === "MessageSpam" ? (
					<>
						{count("amount", "Messages", 2, 100, "From one member.")}
						{within}
					</>
				) : null}
				{shown.type === "DuplicateSpam" ? (
					<>
						{count(
							"amount",
							"Same message",
							2,
							100,
							"How many times one member sends it."
						)}
						{within}
						{toggle(
							"case_sensitive",
							"Letter case matters",
							"Otherwise HI and hi count as the same."
						)}
					</>
				) : null}
				{shown.type === "AttachmentSpam" ? (
					<>
						{count("amount", "Attachments", 1, 100, "From one member.")}
						{within}
					</>
				) : null}
				{shown.type === "Caps" ? (
					<>
						{count(
							"percentage",
							"Capitals, in percent",
							1,
							100,
							"Of a message's letters."
						)}
						{count(
							"minimum_characters",
							"Shortest message checked",
							1,
							10_000,
							"Letters needed before it's checked."
						)}
					</>
				) : null}
				{shown.type === "MessageLength"
					? count("maximum", "Longest message allowed", 0, 100_000, "In characters.")
					: null}
				{shown.type === "Content" ? (
					<Labeled
						title="Allowed in the channel"
						description="A message with anything else matches. Pair it with Only in to cover one channel."
					>
						<div className="grid grid-cols-2 gap-2">
							{CONTENT_KINDS.map(([kindValue, label]) => {
								const isOn = shown.allow.includes(kindValue);

								return (
									<label
										key={kindValue}
										className="flex h-10 cursor-pointer items-center gap-2.5 rounded-[5px] bg-secondary px-3 text-[15.5px]"
									>
										<Checkbox
											checked={isOn}
											disabled={isOn && shown.allow.length === 1}
											onCheckedChange={checked =>
												setField(
													"allow",
													checked
														? [...shown.allow, kindValue]
														: shown.allow.filter(
																entry =>
																	entry !==
																	kindValue
															)
												)
											}
										/>
										{label}
									</label>
								);
							})}
						</div>
					</Labeled>
				) : null}

				{shown.type === "Words" || shown.type === "Regex" ? (
					<>
						{toggle(
							"case_sensitive",
							"Letter case matters",
							"Otherwise Spam and spam match the same."
						)}
						{toggle(
							"normalize",
							"Read styled text as plain",
							"Such as 𝐛𝐨𝐥𝐝 or ｗｉｄｅ letters."
						)}
					</>
				) : null}
			</div>

			{shown.type === "Words" || shown.type === "Regex" ? (
				<div className="grid gap-5 rounded-[8px] bg-card p-4">
					<span className="text-[15.5px] font-semibold">
						Also read through disguises
					</span>
					<DisguiseRows
						value={shown}
						onChange={(key, checked) => setField(key, checked)}
					/>
				</div>
			) : null}
		</EditorDialog>
	);
}

/**
 * What a trigger type looks for, for its dialog.
 */
function describeTriggerType(type: TriggerType, kind: RuleKind): string {
	const where = kind === "name" ? "a name" : "a message";

	switch (type) {
		case "Words":
			return `Matches when ${where} has a word or phrase from your dictionaries.`;
		case "Regex":
			return `Matches when ${where} matches a pattern from your dictionaries.`;
		case "Links":
			return "Matches links by their domain.";
		case "Mentions":
			return "Matches messages that mention too many people or roles.";
		case "MessageSpam":
			return "Matches a member sending many messages quickly.";
		case "DuplicateSpam":
			return "Matches a member sending the same message again and again.";
		case "AttachmentSpam":
			return "Matches a member sending many files quickly.";
		case "Caps":
			return "Matches messages written mostly in capitals.";
		case "MessageLength":
			return "Matches messages over a length.";
		case "Content":
			return "Keeps a channel to the kinds of messages it's for, such as only attachments in a media channel.";
	}
}

/**
 * The rules section for one kind, with its heading.
 */
export function RuleSection({ kind }: { readonly kind: RuleKind }) {
	const { workspace } = useDraft();
	const limit = tierLimit(
		kind === "message" ? "automod_rules" : "automod_name_rules",
		workspace.tier as TierId
	);

	return (
		<SettingSection
			label={kind === "message" ? "Message rules" : "Name rules"}
			note={`Checked from the top down. Your plan runs up to ${limit} ${kind} rules.`}
		>
			<RuleList kind={kind} />
		</SettingSection>
	);
}
