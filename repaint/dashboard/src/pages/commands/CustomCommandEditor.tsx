import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import { Braces, ChevronDown, CircleAlert, Download, EllipsisVertical, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DelayInput, TextChips } from "@/components/settings/Inputs";
import { EntityPicker } from "@/components/settings/Pickers";
import { HelpTip, SubpageHeader } from "@/components/settings/Layout";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/DropdownMenu";
import { Switch } from "@/components/ui/Switch";
import { MESSAGE_NAME, commandOwners } from "@/lib/Commands";
import { useDraft } from "@/lib/Draft";
import { downloadText } from "@/lib/TableFiles";
import { cn } from "@/lib/Utils";
import { ArgumentList } from "@/pages/commands/editor/Arguments";
import {
	CODE_INPUT,
	Issue,
	Select,
	TEXT_INPUT,
	isObject,
	type DraftObject,
	type IssueMap
} from "@/pages/commands/editor/Fields";
import { MessageChoice, useCustomCommandCatalog } from "@/pages/commands/editor/Messages";
import { StepList } from "@/pages/commands/editor/StepFlow";
import { collectStepIds, describeLocation, type CommandPath } from "@/pages/commands/editor/Steps";
import { StepPanel, type StepEdit } from "@/pages/commands/editor/StepPanel";
import {
	checkCustomCommand,
	type CustomCommandCatalog,
	type CustomCommandCheck,
	type CustomCommandMessageKind
} from "@/server/Settings";

/**
 * Discord's names for the permissions a command can require.
 */
const PermissionLabels: Readonly<Record<string, string>> = {
	Administrator: "Administrator",
	ManageGuild: "Manage Server",
	ManageRoles: "Manage Roles",
	ManageChannels: "Manage Channels",
	ManageMessages: "Manage Messages",
	ManageNicknames: "Manage Nicknames",
	ManageThreads: "Manage Threads",
	ModerateMembers: "Timeout Members",
	KickMembers: "Kick Members",
	BanMembers: "Ban Members",
	ViewAuditLog: "View Audit Log",
	MentionEveryone: "Mention Everyone"
};

/**
 * The messages a command sends outside its steps, in the order the editor lists them.
 */
const COMMAND_MESSAGES: readonly {
	readonly kind: CustomCommandMessageKind;
	readonly label: string;
	readonly description: string;
}[] = [
	{
		kind: "cooldown",
		label: "On cooldown",
		description: "When a member runs it before the cooldown ends."
	},
	{
		kind: "failed",
		label: "Stopped unexpectedly",
		description: "When a step can't run, such as a missing channel or a run limit."
	},
	{
		kind: "done",
		label: "Finished without replying",
		description:
			"Slash commands must answer, so this is sent when no step replied. An empty message removes the reply instead."
	},
	{
		kind: "denied",
		label: "Missing permissions",
		description: "When a member without the required permissions runs it with a prefix."
	},
	{
		kind: "expired",
		label: "Prompt expired",
		description:
			"When someone presses a prompt's button after it expired or the command changed."
	},
	{
		kind: "not_allowed",
		label: "Prompt not allowed",
		description: "When someone who isn't allowed presses a prompt's button."
	},
	{
		kind: "already_pressed",
		label: "Prompt already answered",
		description:
			"When a member presses a prompt that takes one press per member a second time."
	}
];

/**
 * Commands › Custom › one command: its arguments and steps, with its settings beside them. Changes
 * go straight into the draft, so the save bar saves them with everything else.
 */
export function CustomCommandEditor({ name }: { readonly name: string }) {
	const { workspace, draft, update } = useDraft();
	const navigate = useNavigate();
	const catalog = useCustomCommandCatalog();
	// The name a rename is moving to, until the address catches up with it.
	const renaming = useRef<string | null>(null);

	if (renaming.current === name) renaming.current = null;

	const index = draft.commands.custom.findIndex(
		entry => entry.name === name || entry.name === renaming.current
	);
	const command = index === -1 ? null : (draft.commands.custom[index] as unknown as DraftObject);

	const toList = () =>
		void navigate({
			to: "/$guildId/$page/$",
			params: { guildId: workspace.server.id, page: "commands", _splat: "custom" },
			replace: true,
			resetScroll: false
		});

	// Discarding a new command, or deleting this one, leaves nothing to edit here.
	useEffect(() => {
		if (index === -1) toList();
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- Only the command's presence matters.
	}, [index === -1]);

	if (!command || !catalog) return null;

	return (
		<Editor
			key={index}
			command={command}
			catalog={catalog}
			onChange={change =>
				update(config =>
					change(config.commands.custom[index] as unknown as DraftObject)
				)
			}
			onRename={next => {
				renaming.current = next;
				update(config => void (config.commands.custom[index]!.name = next));
				void navigate({
					to: "/$guildId/$page/$",
					params: {
						guildId: workspace.server.id,
						page: "commands",
						_splat: `custom/${next}`
					},
					replace: true,
					resetScroll: false
				});
			}}
			onDelete={() => {
				toList();
				update(config => void config.commands.custom.splice(index, 1));
			}}
		/>
	);
}

/**
 * The editor for a command that exists.
 */
function Editor({
	command,
	catalog,
	onChange,
	onRename,
	onDelete
}: {
	readonly command: DraftObject;
	readonly catalog: CustomCommandCatalog;
	/** Changes the command in the draft. */
	readonly onChange: (change: (command: DraftObject) => void) => void;
	readonly onRename: (name: string) => void;
	readonly onDelete: () => void;
}) {
	const { workspace, draft } = useDraft();
	const body = useRef<HTMLDivElement>(null);
	const analysis = useCommandAnalysis(command, catalog);
	const usedIds = useMemo(() => collectStepIds(command.steps), [command.steps]);
	const [stepEdit, setStepEdit] = useState<StepEdit | null>(null);
	const [isStepOpen, setStepOpen] = useState(false);
	const [isJsonOpen, setJsonOpen] = useState(false);
	const name = String(command.name ?? "");
	const owners = commandOwners(workspace.commands, draft);
	const permissions = Array.isArray(command.permissions)
		? (command.permissions as string[])
		: [];
	const cooldown = isObject(command.cooldown) ? command.cooldown : null;
	// Keeps the fields on screen while the cooldown section folds shut.
	const lastCooldown = useRef(cooldown);
	if (cooldown) lastCooldown.current = cooldown;
	const shownCooldown = cooldown ?? lastCooldown.current;
	const messages = isObject(command.messages) ? command.messages : {};
	const steps = Array.isArray(command.steps) ? command.steps : [];

	const set = (field: string, value: unknown) =>
		onChange(current => void (current[field] = value));

	/**
	 * Scrolls to the part of the command a problem belongs to, and flashes it.
	 */
	const reveal = (path: string) => {
		const target = [...(body.current?.querySelectorAll<HTMLElement>("[data-path]") ?? [])]
			.filter(
				element =>
					path === element.dataset.path ||
					path.startsWith(`${element.dataset.path}.`)
			)
			.sort((left, right) => right.dataset.path!.length - left.dataset.path!.length)[0];

		if (!target) return;

		const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

		target.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
		target.animate(
			[
				{ boxShadow: "0 0 0 3px rgb(239 68 68 / 0.7)" },
				{ boxShadow: "0 0 0 3px rgb(239 68 68 / 0)" }
			],
			{ duration: 1_200, delay: still ? 0 : 300, easing: "ease-out" }
		);
	};

	return (
		<div ref={body}>
			<SubpageHeader
				title={name}
				parents={[{ label: "Custom", path: "custom" }]}
				actions={
					<>
						<label className="flex items-center gap-2.5 text-[15.5px] font-medium text-muted-foreground">
							{command.enabled === false ? "Off" : "On"}
							<Switch
								aria-label="Command enabled"
								checked={command.enabled !== false}
								onCheckedChange={enabled => set("enabled", enabled)}
							/>
						</label>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="secondary"
									size="icon"
									aria-label={`Options for ${name}`}
									className="size-10 rounded-[6px]"
								>
									<EllipsisVertical
										aria-hidden="true"
										className="size-[18px]"
									/>
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
								sideOffset={6}
								className="min-w-48"
							>
								<DropdownMenuItem
									className="gap-2.5 py-2 text-[15.5px]"
									onSelect={() => setJsonOpen(true)}
								>
									<Braces aria-hidden="true" />
									Edit as JSON
								</DropdownMenuItem>
								<DropdownMenuItem
									className="gap-2.5 py-2 text-[15.5px]"
									onSelect={() =>
										downloadText(
											`${name}.json`,
											JSON.stringify(command, null, "\t"),
											"application/json"
										)
									}
								>
									<Download aria-hidden="true" />
									Export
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
					</>
				}
			>
				<div data-path="description" className="mt-2 grid max-w-[640px] gap-1">
					<input
						type="text"
						aria-label="Description"
						maxLength={100}
						placeholder="What it does, shown in Discord's command list"
						value={String(command.description ?? "")}
						className="-mx-2 cursor-text rounded-[5px] bg-transparent px-2 py-1 text-lg text-muted-foreground ring-1 ring-white/[0.08] transition-[background-color,box-shadow] duration-150 outline-none placeholder:text-subtle hover:bg-card hover:ring-white/[0.14] focus-visible:bg-card focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
						onChange={event => set("description", event.target.value)}
					/>
					{analysis.issues.get("description") ? (
						<Issue>{analysis.issues.get("description")}</Issue>
					) : null}
				</div>
			</SubpageHeader>

			<Problems command={command} issues={analysis.issues} onReveal={reveal} />

			<div className="grid grid-cols-[minmax(0,1fr)_340px] items-start gap-8 max-lg:grid-cols-1">
				<div className="grid gap-8">
					<EditorSection
						title="Arguments"
						description="What members give the command. Slash commands show them as options; message commands read them in order, and named ones as --name."
					>
						<ArgumentList
							value={Array.isArray(command.arguments) ? command.arguments : []}
							issues={analysis.issues}
							catalog={catalog}
							onChange={next => set("arguments", next)}
						/>
					</EditorSection>
					<EditorSection
						title="Steps"
						description="What it does, from top to bottom. Each step can use the arguments and the results of the steps before it."
					>
						<StepList
							steps={steps}
							path={["steps"]}
							context={{
								scopeAt: analysis.scopeAt,
								issues: analysis.issues,
								usedIds,
								onEdit: edit => {
									setStepEdit(edit);
									setStepOpen(true);
								}
							}}
							onChange={next => set("steps", next)}
						/>
					</EditorSection>
				</div>

				<aside
					aria-label="Command settings"
					className="sticky top-6 grid gap-3 max-lg:static"
				>
					<Panel>
						<NameField
							key={name}
							name={name}
							issue={analysis.issues.get("name")}
							check={next => {
								if (!MESSAGE_NAME.test(next) || next.length > 32)
									return "Use up to 32 lowercase letters, numbers, and single dashes.";

								const owner = owners.get(next);

								return owner && owner !== name
									? `${next} already runs ${owner}.`
									: null;
							}}
							onRename={onRename}
						/>
						<Row
							title="Aliases"
							description="Other names that run it with a prefix."
						>
							<TextChips
								label="Aliases"
								placeholder="Add an alias"
								maximum={10}
								value={
									Array.isArray(command.aliases)
										? (command.aliases as string[])
										: []
								}
								check={alias => {
									if (alias.length > 32)
										return "Aliases can be up to 32 characters.";
									if (!MESSAGE_NAME.test(alias))
										return "Use lowercase letters, numbers, and single dashes between them.";

									const owner = owners.get(alias);

									return owner && owner !== name
										? `${alias} already runs ${owner}.`
										: null;
								}}
								onChange={next => set("aliases", next)}
							/>
						</Row>
					</Panel>

					<Panel>
						<Row
							title="Default permissions"
							description="Who can use it until you change that in Server Settings › Integrations."
							help="Discord hides the command from members without every permission picked here, and Repaint applies the same rule to prefix runs. Server Settings › Integrations › Repaint can override it for specific roles, members, and channels. Pick nothing to let everyone use it."
						>
							<PermissionMenu
								value={permissions}
								onChange={next => set("permissions", next)}
							/>
						</Row>
						<Row
							title="Reply ephemerally"
							description={`Only the user that ran /${name} can see its output.`}
						>
							<Select
								label="Reply ephemerally"
								className="w-full"
								value={
									command.ephemeral === true
										? "on"
										: command.ephemeral === false
											? "off"
											: "default"
								}
								options={[
									{
										value: "default",
										label: `Server setting (${draft.commands.ephemeral ? "on" : "off"})`
									},
									{ value: "on", label: "On" },
									{ value: "off", label: "Off" }
								]}
								onChange={next =>
									set(
										"ephemeral",
										next === "default" ? null : next === "on"
									)
								}
							/>
						</Row>
					</Panel>

					<Panel>
						<div>
							<div className="flex items-center gap-4">
								<div className="grid flex-1 gap-0.5">
									<span className="text-[16px] font-semibold">
										Cooldown
									</span>
									<span className="text-[15px] text-muted-foreground">
										A wait between runs.
									</span>
								</div>
								<Switch
									aria-label="Cooldown"
									checked={cooldown !== null}
									onCheckedChange={checked =>
										set(
											"cooldown",
											checked
												? {
														scope: "user",
														duration: "30s",
														bypass_roles: []
													}
												: null
										)
									}
								/>
							</div>
							<Expand isOpen={cooldown !== null}>
								{shownCooldown ? (
									<div className="grid gap-3 pt-4">
										<div data-path="cooldown" className="flex gap-2">
											<input
												type="text"
												aria-label="Cooldown length"
												placeholder="30s"
												className={cn(CODE_INPUT, "w-24")}
												aria-invalid={
													analysis.issues.has(
														"cooldown.duration"
													) || undefined
												}
												value={String(
													shownCooldown.duration ?? ""
												)}
												onChange={event =>
													set("cooldown", {
														...shownCooldown,
														duration: event.target.value
													})
												}
											/>
											<Select
												label="Cooldown applies to"
												className="min-w-0 flex-1"
												value={String(
													shownCooldown.scope ?? "user"
												)}
												options={[
													{
														value: "user",
														label: "Each member"
													},
													{
														value: "channel",
														label: "Each channel"
													},
													{
														value: "guild",
														label: "Whole server"
													}
												]}
												onChange={scope =>
													set("cooldown", {
														...shownCooldown,
														scope
													})
												}
											/>
										</div>
										{analysis.issues.get("cooldown.duration") ? (
											<Issue>
												{analysis.issues.get(
													"cooldown.duration"
												)}
											</Issue>
										) : null}
										<Row
											title="Skips the cooldown"
											description="Members with any of these roles."
										>
											<EntityPicker
												label="Roles that skip the cooldown"
												noun="role"
												roles={workspace.roles}
												maximum={25}
												value={
													Array.isArray(
														shownCooldown.bypass_roles
													)
														? (shownCooldown.bypass_roles as string[])
														: []
												}
												onChange={next =>
													set("cooldown", {
														...shownCooldown,
														bypass_roles: next
													})
												}
											/>
										</Row>
									</div>
								) : null}
							</Expand>
						</div>
					</Panel>

					<Panel>
						<Row title="Delete input message">
							<DelayInput
								label="Delete input message"
								offLabel="Don't delete"
								minimum={0}
								value={
									typeof command.delete_input_after === "number"
										? command.delete_input_after
										: null
								}
								onChange={delay => set("delete_input_after", delay)}
							/>
						</Row>
						<Row title="Delete output message">
							<DelayInput
								label="Delete output message"
								offLabel="Don't delete"
								value={
									typeof command.delete_output_after === "number"
										? command.delete_output_after
										: null
								}
								onChange={delay => set("delete_output_after", delay)}
							/>
						</Row>
					</Panel>

					<MessagesPanel
						messages={messages}
						issues={analysis.issues}
						catalog={catalog}
						onChange={(kind, value) =>
							set("messages", { ...messages, [kind]: value })
						}
					/>
				</aside>
			</div>

			<StepPanel
				edit={stepEdit}
				open={isStepOpen}
				usedIds={usedIds}
				onOpenChange={setStepOpen}
			/>
			<JsonDialog
				open={isJsonOpen}
				command={command}
				onOpenChange={setJsonOpen}
				onApply={next =>
					onChange(current =>
						Object.assign(current, { ...next, name: current.name })
					)
				}
			/>
		</div>
	);
}

/**
 * The command's name. It's committed when the box loses focus, since the page's address follows it.
 */
function NameField({
	name,
	issue,
	check,
	onRename
}: {
	readonly name: string;
	readonly issue?: string;
	readonly check: (name: string) => string | null;
	readonly onRename: (name: string) => void;
}) {
	const [text, setText] = useState(name);
	const [error, setError] = useState("");

	const commit = () => {
		const next = text.trim();

		if (next === name) return setError("");

		const problem = check(next);

		if (problem) return setError(problem);

		onRename(next);
	};

	return (
		<Row title="Name" description="Members run it as /name, or with a prefix.">
			<div
				data-path="name"
				className="flex items-center rounded-[5px] bg-secondary focus-within:ring-2 focus-within:ring-ring"
			>
				<span aria-hidden="true" className="pl-3 font-mono text-[15px] text-subtle">
					/
				</span>
				<input
					type="text"
					aria-label="Command name"
					maxLength={32}
					autoComplete="off"
					spellCheck={false}
					aria-invalid={error || issue ? true : undefined}
					className={cn(CODE_INPUT, "bg-transparent pl-1 focus-visible:ring-0")}
					value={text}
					onChange={event => {
						setError("");
						setText(event.target.value.toLowerCase());
					}}
					onBlur={commit}
					onKeyDown={event => {
						if (event.key === "Enter") commit();
						if (event.key === "Escape") {
							setText(name);
							setError("");
						}
					}}
				/>
			</div>
			{error || issue ? <Issue>{error || issue}</Issue> : null}
		</Row>
	);
}

/**
 * The messages the command sends outside its steps, folded away until opened.
 */
function MessagesPanel({
	messages,
	issues,
	catalog,
	onChange
}: {
	readonly messages: DraftObject;
	readonly issues: IssueMap;
	readonly catalog: CustomCommandCatalog;
	readonly onChange: (kind: CustomCommandMessageKind, value: DraftObject | null) => void;
}) {
	const changed = COMMAND_MESSAGES.filter(entry => isObject(messages[entry.kind])).length;
	const hasIssue = [...issues.keys()].some(path => path.startsWith("messages."));
	const [isOpen, setOpen] = useState(hasIssue);

	return (
		<Panel>
			<div>
				<button
					type="button"
					aria-expanded={isOpen}
					className="-m-1 flex items-center gap-3 rounded-[6px] p-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
					onClick={() => setOpen(!isOpen)}
				>
					<span className="grid flex-1 gap-0.5">
						<span className="text-[16px] font-semibold">Messages</span>
						<span className="text-[15px] text-muted-foreground">
							{changed
								? `${changed} changed from the default`
								: "What Repaint sends outside the steps."}
						</span>
					</span>
					<ChevronDown
						aria-hidden="true"
						className={cn(
							"size-5 text-muted-foreground transition-transform duration-200",
							isOpen && "rotate-180"
						)}
					/>
				</button>
				<Expand isOpen={isOpen}>
					<div className="grid gap-5 pt-6">
						{COMMAND_MESSAGES.map(entry => (
							<div key={entry.kind} data-path={`messages.${entry.kind}`}>
								<MessageChoice
									kind={entry.kind}
									label={entry.label}
									description={entry.description}
									value={messages[entry.kind]}
									issue={
										[...issues].find(([path]) =>
											path.startsWith(`messages.${entry.kind}`)
										)?.[1]
									}
									catalog={catalog}
									onChange={value => onChange(entry.kind, value)}
								/>
							</div>
						))}
					</div>
				</Expand>
			</div>
		</Panel>
	);
}

/**
 * The command's problems, each a button to the part it's about.
 */
function Problems({
	command,
	issues,
	onReveal
}: {
	readonly command: DraftObject;
	readonly issues: IssueMap;
	readonly onReveal: (path: string) => void;
}) {
	const list = [...issues];

	return (
		<Expand isOpen={list.length > 0} closedClassName="-mt-4">
			<section
				aria-label="Problems"
				className="mb-8 rounded-[8px] bg-destructive/10 px-4 py-3.5 ring-1 ring-destructive/30"
			>
				<h2 className="flex items-center gap-2 text-[16.5px] font-semibold text-destructive">
					<CircleAlert aria-hidden="true" className="size-[18px]" />
					{list.length === 1 ? "1 problem to fix" : `${list.length} problems to fix`}
				</h2>
				<ul className="mt-1.5 grid gap-0.5">
					{list.slice(0, 6).map(([path, message]) => (
						<li key={path}>
							<button
								type="button"
								className="rounded-[4px] text-left text-[15px] text-foreground/90 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
								onClick={() => onReveal(path)}
							>
								<span className="font-semibold">
									{describeLocation(command, path)}
								</span>{" "}
								{message}
							</button>
						</li>
					))}
				</ul>
			</section>
		</Expand>
	);
}

/**
 * Picks the permissions the command requires.
 */
function PermissionMenu({
	value,
	onChange
}: {
	readonly value: readonly string[];
	readonly onChange: (value: string[]) => void;
}) {
	const summary =
		value.length === 0
			? "Anyone"
			: value.length === 1
				? (PermissionLabels[value[0]!] ?? value[0]!)
				: `${value.length} permissions`;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<button
					type="button"
					className="flex h-10 w-full items-center justify-between gap-2 rounded-[5px] bg-secondary px-3 text-[15.5px] transition-colors outline-none hover:bg-control-hover focus-visible:ring-2 focus-visible:ring-ring"
				>
					{summary}
					<ChevronDown aria-hidden="true" className="size-4 text-muted-foreground" />
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={8}
				className="w-(--radix-dropdown-menu-trigger-width)"
			>
				{Object.entries(PermissionLabels).map(([permission, label]) => (
					<DropdownMenuCheckboxItem
						key={permission}
						className="py-2 text-[15.5px]"
						checked={value.includes(permission)}
						onSelect={event => event.preventDefault()}
						onCheckedChange={checked =>
							onChange(
								checked
									? [...value, permission]
									: value.filter(entry => entry !== permission)
							)
						}
					>
						{label}
					</DropdownMenuCheckboxItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The whole command as JSON, for changes the editor doesn't cover.
 */
function JsonDialog({
	open,
	command,
	onOpenChange,
	onApply
}: {
	readonly open: boolean;
	readonly command: DraftObject;
	readonly onOpenChange: (open: boolean) => void;
	readonly onApply: (command: DraftObject) => void;
}) {
	const [source, setSource] = useState(() => JSON.stringify(command, null, "\t"));
	const [error, setError] = useState("");
	const [isChecking, setChecking] = useState(false);
	const { workspace } = useDraft();
	const check = useServerFn(checkCustomCommand);

	// Each opening starts from the command as it is now.
	useEffect(() => {
		if (!open) return;

		setSource(JSON.stringify(command, null, "\t"));
		setError("");
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- Only an opening resets it.
	}, [open]);

	const apply = async () => {
		let parsed: unknown;

		try {
			parsed = JSON.parse(source);
		} catch (caught) {
			return setError(`This isn't valid JSON: ${(caught as Error).message}`);
		}

		if (!isObject(parsed)) return setError("The JSON must be an object, in { }.");

		setChecking(true);

		try {
			// The editor can only show a command of the right shape; smaller problems are fine, since
			// they show in the editor afterwards.
			const result = await check({
				data: {
					csrfToken: workspace.csrfToken,
					command: JSON.stringify({ ...parsed, name: command.name })
				}
			});

			if (!result.scopes)
				return setError(
					result.issues
						.slice(0, 3)
						.map(issue => `${issue.path || "The command"}: ${issue.message}`)
						.join(" ")
				);

			onApply(parsed);
			onOpenChange(false);
		} catch {
			setError("Couldn't check the JSON. Try again.");
		} finally {
			setChecking(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[calc(100dvh-4rem)] grid-rows-[auto_minmax(0,1fr)_auto] rounded-[10px] border-0 bg-card sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle className="text-2xl">Edit as JSON</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						The whole command. Its name stays as it is; rename it from the editor.
					</DialogDescription>
				</DialogHeader>
				<textarea
					aria-label="Command JSON"
					spellCheck={false}
					className={cn(
						TEXT_INPUT,
						"h-[60dvh] resize-none py-2.5 font-mono text-[14px] leading-relaxed"
					)}
					value={source}
					onChange={event => {
						setError("");
						setSource(event.target.value);
					}}
				/>
				<DialogFooter className="items-center">
					{error ? <Issue>{error}</Issue> : null}
					<DialogClose asChild>
						<Button variant="secondary" className="rounded-[6px]">
							Cancel
						</Button>
					</DialogClose>
					<Button
						className="rounded-[6px] shadow-none active:translate-y-0 active:shadow-none"
						disabled={isChecking}
						onClick={() => void apply()}
					>
						{isChecking ? "Checking…" : "Apply JSON"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function EditorSection({
	title,
	description,
	children
}: {
	readonly title: string;
	readonly description: string;
	readonly children: ReactNode;
}) {
	return (
		<section className="grid gap-3">
			<div className="grid gap-1">
				<h2 className="text-2xl font-bold tracking-tight">{title}</h2>
				<p className="text-[15.5px] text-muted-foreground">{description}</p>
			</div>
			{children}
		</section>
	);
}

function Panel({ children }: { readonly children: ReactNode }) {
	return <div className="grid gap-4 rounded-[8px] bg-card p-4">{children}</div>;
}

function Row({
	title,
	description,
	help,
	children
}: {
	readonly title: string;
	readonly description?: string;
	readonly help?: ReactNode;
	readonly children: ReactNode;
}) {
	return (
		<div className="grid gap-2">
			<div className="grid gap-0.5">
				<span className="flex items-center gap-1.5 text-[16px] font-semibold">
					{title}
					{help ? <HelpTip label={title}>{help}</HelpTip> : null}
				</span>
				{description ? (
					<span className="text-[15px] text-muted-foreground">{description}</span>
				) : null}
			</div>
			{children}
		</div>
	);
}

/**
 * Folds its content open and shut.
 */
function Expand({
	isOpen,
	closedClassName,
	children
}: {
	readonly isOpen: boolean;
	/** Extra classes while shut, such as a margin that cancels the gap it would leave. */
	readonly closedClassName?: string;
	readonly children: ReactNode;
}) {
	return (
		<div
			inert={!isOpen}
			className={cn(
				"grid transition-[grid-template-rows,opacity,margin] duration-200 ease-out-quint",
				isOpen
					? "grid-rows-[1fr] opacity-100"
					: cn("grid-rows-[0fr] opacity-0", closedClassName)
			)}
		>
			<div className="min-h-0 overflow-hidden">{children}</div>
		</div>
	);
}

/**
 * Checks the command on the server as it changes, and resolves the variables each step position
 * has from the latest result.
 */
function useCommandAnalysis(
	command: DraftObject,
	catalog: CustomCommandCatalog
): { issues: IssueMap; scopeAt: (path: CommandPath) => ResponseVariableDefinitions } {
	const { workspace } = useDraft();
	const check = useServerFn(checkCustomCommand);
	const [result, setResult] = useState<CustomCommandCheck | null>(null);
	const lastScopes = useRef<CustomCommandCheck["scopes"]>(null);
	const source = JSON.stringify(command);

	useEffect(() => {
		let isCancelled = false;
		// Typing settles before the check runs, so each pause costs one request.
		const timer = setTimeout(() => {
			check({ data: { csrfToken: workspace.csrfToken, command: source } })
				.then(next => !isCancelled && setResult(next))
				.catch(() => undefined);
		}, 350);

		return () => {
			isCancelled = true;
			clearTimeout(timer);
		};
	}, [check, source, workspace.csrfToken]);

	return useMemo(() => {
		const issues = new Map<string, string>();

		for (const issue of result?.issues ?? [])
			if (!issues.has(issue.path)) issues.set(issue.path, issue.message);
		if (result?.scopes) lastScopes.current = result.scopes;

		const scopes = lastScopes.current ?? {};
		// Positions the last check didn't cover still know the arguments.
		const args = Object.fromEntries(
			Object.entries(Object.values(scopes)[0] ?? {}).filter(([name]) =>
				name.startsWith("args.")
			)
		);

		return {
			issues,
			scopeAt: path => ({ ...catalog.variables, ...(scopes[path.join(".")] ?? args) })
		};
	}, [result, catalog.variables]);
}
