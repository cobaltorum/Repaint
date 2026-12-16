import type { RawGuildConfig } from "@repaint/config";
import { isCommandEnabled, isCommandFeatureEnabled } from "@repaint/config/commands";
import { ChevronRight, RotateCcw, Search } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { DelayInput, TextChips } from "@/components/settings/Inputs";
import { HelpTip, SubpageHeader } from "@/components/settings/Layout";
import { Switch } from "@/components/ui/Switch";
import {
	COMMAND_FEATURE_NAMES,
	COMMAND_GROUPS,
	COMMAND_GUIDE,
	MESSAGE_NAME,
	changeCommand,
	commandOwners
} from "@/lib/Commands";
import { useDraft } from "@/lib/Draft";
import type { BuiltInCommand } from "@/lib/Types";
import { cn } from "@/lib/Utils";

type CommandOverride = RawGuildConfig["commands"]["overrides"][string];

/**
 * The most aliases one command can have.
 */
const MAXIMUM_ALIASES = 25;

/**
 * Commands › Built-in commands: each of Repaint's own commands, grouped, with a switch to turn it
 * on or off and its other settings a click away. Only commands that are on show up in Discord.
 */
export function BuiltInCommands() {
	const { workspace, draft } = useDraft();
	const [search, setSearch] = useState("");
	const [open, setOpen] = useState<string | null>(null);
	const settings = draft.commands;
	const query = search.trim().toLowerCase();
	const owners = commandOwners(workspace.commands, draft);

	const groups = COMMAND_GROUPS.map(group => ({
		group,
		commands: workspace.commands.filter(
			command =>
				(COMMAND_GUIDE[command.name]?.group ?? "Utility") === group &&
				`${command.name} ${COMMAND_GUIDE[command.name]?.description ?? ""} ${(settings.overrides[command.name]?.aliases ?? command.aliases).join(" ")}`
					.toLowerCase()
					.includes(query)
		)
	})).filter(entry => entry.commands.length);

	return (
		<>
			<SubpageHeader title="Built-in" />

			<section className="mb-7">
				<div className="mb-4 flex items-center justify-end gap-4">
					<label className="flex h-10 w-72 items-center gap-2 rounded-[5px] bg-card px-3 focus-within:ring-2 focus-within:ring-ring max-sm:w-48">
						<Search aria-hidden="true" className="size-4 shrink-0 text-subtle" />
						<input
							type="search"
							aria-label="Search commands"
							placeholder="Search commands"
							value={search}
							className="min-w-0 flex-1 bg-transparent text-[15.5px] outline-none placeholder:text-subtle"
							onChange={event => setSearch(event.target.value)}
						/>
					</label>
				</div>

				{groups.map(({ group, commands }) => (
					<div key={group} className="mb-5 duration-200 animate-in fade-in">
						<div className="mb-2 flex min-h-7 items-center justify-between gap-4 pr-5 pl-1">
							<h3 className="text-[15.5px] font-semibold text-muted-foreground">
								{group}
							</h3>
							{!query ? (
								<GroupSwitch
									group={group}
									commands={commands.filter(
										command => command.isOffByDefault
									)}
								/>
							) : null}
						</div>
						<div className="divide-y divide-white/[0.06] overflow-hidden rounded-[10px] bg-card">
							{commands.map(command => (
								<CommandRow
									key={command.name}
									command={command}
									owners={owners}
									isOpen={open === command.name}
									onToggle={() =>
										setOpen(current =>
											current === command.name
												? null
												: command.name
										)
									}
								/>
							))}
						</div>
					</div>
				))}

				{!groups.length ? (
					<p className="rounded-[10px] bg-card px-5 py-6 text-center text-[15.5px] text-muted-foreground duration-200 animate-in fade-in">
						No commands match “{search.trim()}”. Try a command's name or alias.
					</p>
				) : null}
			</section>
		</>
	);
}

/**
 * One built-in command: its name, aliases, and what it does, with a switch to turn it off. Opening
 * it shows the rest of its settings beneath, and only values that differ from the defaults are
 * saved.
 */
function CommandRow({
	command,
	owners,
	isOpen,
	onToggle
}: {
	readonly command: BuiltInCommand;
	/** Which command each name belongs to now. */
	readonly owners: ReadonlyMap<string, string>;
	readonly isOpen: boolean;
	readonly onToggle: () => void;
}) {
	const { draft, update } = useDraft();
	const panelId = useId();
	const settings = draft.commands;
	const override = settings.overrides[command.name] ?? {};
	const description = COMMAND_GUIDE[command.name]?.description;
	const isMessage = MESSAGE_NAME.test(command.name);
	const isEnabled = isCommandEnabled(command.name, draft);
	const missingFeature =
		command.feature && !isCommandFeatureEnabled(command.feature, draft)
			? COMMAND_FEATURE_NAMES[command.feature]
			: null;
	const aliases = override.aliases ?? command.aliases;
	const isChanged = Object.keys(override).length > 0;

	const change = (changes: Partial<CommandOverride>) =>
		update(config => changeCommand(config, command, changes));

	return (
		<div>
			<div className="flex items-center gap-4 py-3.5 pr-5 pl-3">
				{isMessage ? (
					<button
						type="button"
						aria-expanded={isOpen}
						aria-controls={panelId}
						className="flex min-w-0 flex-1 items-start gap-2 rounded-[5px] py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
						onClick={onToggle}
					>
						<ChevronRight
							aria-hidden="true"
							className={cn(
								"mt-1 size-[18px] shrink-0 text-subtle transition-transform duration-200 ease-out-quint",
								isOpen && "rotate-90"
							)}
						/>
						<CommandSummary
							name={command.name}
							aliases={aliases}
							description={description}
							isEnabled={isEnabled}
							missingFeature={missingFeature}
							isChanged={isChanged}
						/>
					</button>
				) : (
					<div className="flex min-w-0 flex-1 items-start gap-2 py-0.5 pl-[26px]">
						<CommandSummary
							name={command.name}
							aliases={[]}
							description={description}
							isEnabled={isEnabled}
							missingFeature={missingFeature}
							isChanged={false}
						/>
					</div>
				)}
				{isMessage ? (
					<Switch
						checked={isEnabled}
						disabled={missingFeature !== null}
						aria-label={`${command.name} enabled`}
						onCheckedChange={checked => change({ enabled: checked })}
					/>
				) : (
					<span className="shrink-0 rounded-[4px] bg-secondary px-2 py-1 text-sm text-muted-foreground">
						Context menu
					</span>
				)}
			</div>

			{isMessage ? (
				<div
					id={panelId}
					inert={!isOpen}
					className={cn(
						"grid transition-[grid-template-rows,opacity] duration-300 ease-out-quint",
						isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
					)}
				>
					<div className="overflow-hidden">
						<div className="mx-3 mb-4 grid gap-5 rounded-[8px] bg-background/50 px-5 py-4">
							<Field
								title="Aliases"
								description="Other names that run this command after a prefix. Removing them all leaves only its name."
							>
								<TextChips
									label={`Aliases for ${command.name}`}
									placeholder="Add an alias"
									value={aliases}
									maximum={MAXIMUM_ALIASES}
									check={alias => {
										if (alias.length > 32)
											return "Aliases can be up to 32 characters.";
										if (!MESSAGE_NAME.test(alias))
											return "Use lowercase letters, numbers, and single dashes between them.";

										const owner = owners.get(alias);

										return owner && owner !== command.name
											? `${alias} already runs ${owner}.`
											: null;
									}}
									onChange={next => change({ aliases: next })}
								/>
							</Field>

							<Field
								title="Reply ephemerally"
								description={`Only the user that ran /${command.name} can see its output.${override.ephemeral === undefined ? " Follows the server's setting." : ""}`}
								control={
									<Switch
										checked={override.ephemeral ?? settings.ephemeral}
										aria-label={`Reply ephemerally for ${command.name}`}
										onCheckedChange={checked =>
											change({ ephemeral: checked })
										}
									/>
								}
							/>

							<div className="grid grid-cols-2 gap-5 max-sm:grid-cols-1">
								<Field title="Delete input message">
									<DelayInput
										label={`Delete ${command.name}'s command message`}
										offLabel="Don't delete"
										minimum={0}
										value={override.delete_input_after ?? null}
										onChange={delay =>
											change({ delete_input_after: delay })
										}
									/>
								</Field>
								<Field
									title="Delete output message"
									help="This does not apply to errors. They're deleted by the error setting on the Responses page."
								>
									<DelayInput
										label={`Delete ${command.name}'s reply`}
										offLabel="Don't delete"
										value={override.delete_output_after ?? null}
										onChange={delay =>
											change({ delete_output_after: delay })
										}
									/>
								</Field>
							</div>

							{/* Always there, so it can open smoothly; closed, it also takes back the gap above it. */}
							<div
								inert={!isChanged}
								className={cn(
									"grid transition-[grid-template-rows,opacity,margin] duration-300 ease-out-quint",
									isChanged
										? "grid-rows-[1fr] opacity-100"
										: "-mt-5 grid-rows-[0fr] opacity-0"
								)}
							>
								<div className="overflow-hidden">
									<button
										type="button"
										className="flex w-fit items-center gap-2 rounded-[5px] text-[15.5px] font-medium text-lilac underline-offset-4 hover:underline"
										onClick={() =>
											change({
												enabled: undefined,
												ephemeral: undefined,
												delete_input_after: undefined,
												delete_output_after: undefined,
												aliases: undefined
											})
										}
									>
										<RotateCcw
											aria-hidden="true"
											className="size-4"
										/>
										Restore defaults
									</button>
								</div>
							</div>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}

/**
 * Turns every command in a group that starts off on or off at once. Groups without any have no
 * switch.
 */
function GroupSwitch({
	group,
	commands
}: {
	readonly group: string;
	readonly commands: readonly BuiltInCommand[];
}) {
	const { draft, update } = useDraft();

	if (!commands.length) return null;

	return (
		<label className="flex cursor-pointer items-center gap-3 text-[15px] text-muted-foreground">
			Turn all on
			<Switch
				checked={commands.every(command => isCommandEnabled(command.name, draft))}
				aria-label={`Turn on all ${group.toLowerCase()} commands`}
				onCheckedChange={checked =>
					update(config => {
						for (const command of commands)
							changeCommand(config, command, { enabled: checked });
					})
				}
			/>
		</label>
	);
}

/**
 * A command's name, its aliases, and what it does. A turned-off command fades back; a changed one
 * has a lilac dot.
 */
function CommandSummary({
	name,
	aliases,
	description,
	isEnabled,
	missingFeature,
	isChanged
}: {
	readonly name: string;
	readonly aliases: readonly string[];
	readonly description?: string;
	readonly isEnabled: boolean;
	/** The feature that has to be turned on before the command can be, or null when none is. */
	readonly missingFeature: string | null;
	readonly isChanged: boolean;
}) {
	return (
		<span
			className={cn(
				"grid min-w-0 gap-0.5 transition-opacity duration-200",
				!isEnabled && "opacity-45"
			)}
		>
			<span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
				<span className="text-lg font-semibold tracking-[-0.01em]">{name}</span>
				{aliases.length ? (
					<span className="text-[15px] text-subtle">also {aliases.join(", ")}</span>
				) : null}
				{isChanged ? (
					<span
						aria-label="Changed"
						className="size-2 shrink-0 self-center rounded-full bg-lilac duration-200 animate-in fade-in zoom-in-50"
					/>
				) : null}
				{!isEnabled ? (
					<span className="text-[15px] text-muted-foreground">
						{missingFeature
							? `Turn on ${missingFeature} under Moderation first`
							: "Off"}
					</span>
				) : null}
			</span>
			{description ? (
				<span className="text-[15.5px] text-muted-foreground">{description}</span>
			) : null}
		</span>
	);
}

/**
 * One setting inside an opened command: a title and description, with a control beside them or
 * content under them.
 */
function Field({
	title,
	description,
	help,
	control,
	children
}: {
	readonly title: string;
	readonly description?: string;
	/** How the setting works, shown from a ? beside its title. */
	readonly help?: ReactNode;
	readonly control?: ReactNode;
	readonly children?: ReactNode;
}) {
	return (
		<div className="flex items-center gap-5">
			<div className="grid min-w-0 flex-1 gap-0.5">
				<span className="flex items-center gap-1.5 text-[16.5px] font-semibold">
					{title}
					{help ? <HelpTip label={title}>{help}</HelpTip> : null}
				</span>
				{description ? (
					<span className="text-[15px] text-muted-foreground">{description}</span>
				) : null}
				{children ? <div className="mt-2">{children}</div> : null}
			</div>
			{control}
		</div>
	);
}
