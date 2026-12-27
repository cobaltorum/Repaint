import type { CustomCommandArgumentType } from "@repaint/config";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle
} from "@/components/ui/Dialog";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { undoKeys, useHistory } from "@/lib/History";
import { cn } from "@/lib/Utils";
import { LeavingRow } from "@/pages/commands/CustomCommands";
import type { CustomCommandCatalog } from "@/server/Settings";
import {
	AddButton,
	ArgumentTypeLabels,
	CODE_INPUT,
	InlineSetting,
	Issue,
	NUMBER_INPUT,
	RemoveButton,
	Select,
	SettingsCard,
	StackedSetting,
	TEXT_INPUT,
	isObject,
	type DraftObject,
	type IssueMap
} from "./Fields";
import { MessageChoice } from "./Messages";

/**
 * The most arguments Discord allows a slash command.
 */
const MOST_ARGUMENTS = 25;

/**
 * A command's arguments in the order message commands read them. Each opens in a side panel.
 */
export function ArgumentList({
	value,
	issues,
	catalog,
	onChange
}: {
	readonly value: readonly unknown[];
	readonly issues: IssueMap;
	readonly catalog: CustomCommandCatalog;
	readonly onChange: (value: unknown[]) => void;
}) {
	const [edit, setEdit] = useState<{ index: number; value: DraftObject } | null>(null);
	const [isOpen, setOpen] = useState(false);
	const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
	const names = value.map(entry => (isObject(entry) ? String(entry.name ?? "") : ""));
	// Names added here, which unfold instead of only fading in.
	const [added, setAdded] = useState<ReadonlySet<string>>(new Set());

	const open = (index: number, argument: DraftObject) => {
		setEdit({ index, value: argument });
		setOpen(true);
	};

	const move = (index: number, offset: number) => {
		const next = [...value];

		[next[index], next[index + offset]] = [next[index + offset], next[index]];
		onChange(next);
	};

	const create = () => {
		let name = "value";

		for (let index = 2; names.includes(name); index++) name = `value_${index}`;

		open(-1, { name, description: "", type: "string", required: value.length === 0 });
	};

	return (
		<div className="flex flex-col gap-2">
			{/* Always there, so adding the first argument unfolds it; empty, it takes back its gap. */}
			<ul className="grid overflow-hidden rounded-md bg-card transition-[margin-bottom] duration-200 ease-out-quint empty:-mb-2">
				{value.map((entry, index) => {
					const argument = isObject(entry) ? entry : {};
					const name = names[index]!;
					const issue = [...issues].find(
						([key]) =>
							key === `arguments.${index}` ||
							key.startsWith(`arguments.${index}.`)
					)?.[1];

					return (
						<li key={name || index} data-path={`arguments.${index}`}>
							<LeavingRow
								isNew={added.has(name)}
								isLeaving={leaving.has(name)}
								onGone={() => {
									setLeaving(
										current =>
											new Set(
												[...current].filter(
													entry => entry !== name
												)
											)
									);
									onChange(value.filter(item => item !== entry));
								}}
							>
								<div
									className={cn(
										"flex items-center gap-2 py-1.5 pr-2 pl-1.5",
										index > 0 && "border-t border-border"
									)}
								>
									<button
										type="button"
										className="grid min-w-0 flex-1 gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring"
										onClick={() =>
											open(index, structuredClone(argument))
										}
									>
										<span className="flex flex-wrap items-center gap-2">
											<code className="font-mono text-[15px] font-semibold text-lilac">
												{argument.flag ? `--${name}` : name}
											</code>
											<span className="rounded-sm bg-secondary px-1.5 py-0.5 text-[13px] font-medium text-muted-foreground">
												{ArgumentTypeLabels[
													argument.type as CustomCommandArgumentType
												] ?? ""}
											</span>
											{argument.required ? (
												<span className="rounded-sm bg-secondary px-1.5 py-0.5 text-[13px] font-medium text-muted-foreground">
													Required
												</span>
											) : null}
										</span>
										<span
											className={cn(
												"line-clamp-2 text-[15px] wrap-anywhere sm:line-clamp-1",
												issue
													? "text-destructive"
													: "text-muted-foreground"
											)}
										>
											{issue ??
												(String(argument.description ?? "") ||
													"No description")}
										</span>
									</button>
									<IconButton
										label={`Move ${name} up`}
										disabled={index === 0}
										onClick={() => move(index, -1)}
									>
										<ArrowUp aria-hidden="true" className="size-4" />
									</IconButton>
									<IconButton
										label={`Move ${name} down`}
										disabled={index === value.length - 1}
										onClick={() => move(index, 1)}
									>
										<ArrowDown
											aria-hidden="true"
											className="size-4"
										/>
									</IconButton>
									<IconButton
										label={`Remove ${name}`}
										onClick={() =>
											setLeaving(current =>
												new Set(current).add(name)
											)
										}
									>
										<Trash2 aria-hidden="true" className="size-4" />
									</IconButton>
								</div>
							</LeavingRow>
						</li>
					);
				})}
			</ul>

			<button
				type="button"
				disabled={value.length >= MOST_ARGUMENTS}
				className="flex items-center gap-3 rounded-md border-2 border-dashed border-border px-3 py-3 text-[15.5px] font-semibold text-muted-foreground transition-colors hover:border-lilac/40 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
				onClick={create}
			>
				<span className="grid size-[27px] place-items-center rounded-full bg-lilac text-background">
					<Plus aria-hidden="true" className="size-4" strokeWidth={2.6} />
				</span>
				Add argument
			</button>

			<ArgumentPanel
				open={isOpen}
				edit={edit}
				catalog={catalog}
				takenNames={new Set(names.filter((_, index) => index !== edit?.index))}
				onOpenChange={setOpen}
				onApply={argument => {
					if (edit?.index === -1) {
						setAdded(new Set(added).add(String(argument.name ?? "")));
						onChange([...value, argument]);
					} else
						onChange(
							value.map((entry, position) =>
								position === edit?.index ? argument : entry
							)
						);
				}}
			/>
		</div>
	);
}

function IconButton({
	label,
	disabled,
	onClick,
	children
}: {
	readonly label: string;
	readonly disabled?: boolean;
	readonly onClick: () => void;
	readonly children: React.ReactNode;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			disabled={disabled}
			className="grid size-9 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
			onClick={onClick}
		>
			{children}
		</button>
	);
}

/**
 * Edits one argument on its own copy until Apply, in a panel from the right like steps.
 */
function ArgumentPanel({
	open,
	edit,
	catalog,
	takenNames,
	onOpenChange,
	onApply
}: {
	readonly open: boolean;
	readonly edit: { index: number; value: DraftObject } | null;
	readonly catalog: CustomCommandCatalog;
	readonly takenNames: ReadonlySet<string>;
	readonly onOpenChange: (open: boolean) => void;
	readonly onApply: (argument: DraftObject) => void;
}) {
	const { draft: config } = useDraft();
	const tables = config.commands.tables;
	const history = useHistory<DraftObject>({});
	const draft = history.value;
	const [error, setError] = useState("");
	const type = String(draft.type ?? "string") as CustomCommandArgumentType;
	const isNumeric = type === "integer" || type === "number";
	const hasRange = isNumeric || type === "string" || type === "text";
	const choices = Array.isArray(draft.choices) ? (draft.choices as DraftObject[]) : [];
	const name = String(draft.name ?? "");
	const messages = isObject(draft.messages) ? draft.messages : {};
	const isNew = edit?.index === -1;

	useEffect(() => {
		if (!open || !edit) return;

		history.reset(structuredClone(edit.value));
		setError("");
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, edit]);

	const update = (next: DraftObject) => {
		setError("");
		history.set(next);
	};
	const set = (field: string, value: unknown) => update({ ...draft, [field]: value });
	const setChoice = (index: number, field: string, value: string) =>
		set(
			"choices",
			choices.map((entry, position) =>
				position === index ? { ...entry, [field]: value } : entry
			)
		);

	const apply = () => {
		const next = cleanArgument(draft);
		const problem = takenNames.has(String(next.name))
			? `“${String(next.name)}” is already an argument.`
			: checkArgument(next);

		if (problem) return setError(problem);

		onApply(next);
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-[calc(100dvh-min(4rem,8dvh))] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-lg border-0 bg-background p-0 shadow-sheet sm:max-w-2xl"
				onOpenAutoFocus={event => event.preventDefault()}
				onKeyDown={undoKeys(history)}
			>
				<DialogHeader className="gap-1 px-6 pt-6 max-sm:px-4 max-sm:pt-5 pb-4">
					<DialogTitle className="text-2xl font-bold tracking-tight">
						{isNew ? "Add argument" : "Argument"}
					</DialogTitle>
					<DialogDescription className="text-[15.5px]">
						Something members give the command when they run it.
					</DialogDescription>
				</DialogHeader>

				<div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-3 overflow-y-auto px-6 pb-6 max-sm:px-4">
					<SettingsCard>
						<StackedSetting
							label="Name"
							description={
								<>
									Steps read it as{" "}
									<code className="font-mono text-lilac">
										args.{name || "name"}
									</code>
									.
								</>
							}
						>
							<input
								type="text"
								aria-label="Name"
								className={CODE_INPUT}
								maxLength={32}
								value={name}
								autoComplete="off"
								spellCheck={false}
								onChange={event =>
									set("name", event.target.value.toLowerCase())
								}
							/>
						</StackedSetting>
						<StackedSetting
							label="Description"
							description="Discord shows this next to the option."
						>
							<input
								type="text"
								aria-label="Description"
								className={TEXT_INPUT}
								maxLength={100}
								placeholder="The member to review."
								value={String(draft.description ?? "")}
								onChange={event => set("description", event.target.value)}
							/>
						</StackedSetting>
						<InlineSetting label="Type">
							<Select
								label="Type"
								value={type}
								options={Object.entries(ArgumentTypeLabels).map(
									([value, label]) => ({
										value,
										label
									})
								)}
								onChange={next =>
									update({
										...draft,
										type: next,
										default: null,
										min: null,
										max: null,
										flag: next === "text" ? false : draft.flag
									})
								}
							/>
						</InlineSetting>
						<InlineSetting
							label="Required"
							description="Required arguments come before optional ones."
						>
							<Switch
								aria-label="Required"
								checked={draft.required === true}
								onCheckedChange={checked =>
									update({
										...draft,
										required: checked,
										default: checked ? null : draft.default
									})
								}
							/>
						</InlineSetting>
					</SettingsCard>

					{type === "string" || type === "text" ? (
						<SettingsCard>
							<InlineSetting
								label="Suggest from a table"
								description={
									tables.length
										? "Slash commands suggest the table's keys while members type."
										: "Create a table on the Custom page to suggest its keys."
								}
							>
								<Select
									label="Suggest from a table"
									value={
										typeof draft.autocomplete === "string"
											? draft.autocomplete
											: ""
									}
									options={[
										{ value: "", label: "No suggestions" },
										...tables.map(table => ({
											value: table.name,
											label: table.name
										}))
									]}
									onChange={next => set("autocomplete", next || null)}
								/>
							</InlineSetting>
						</SettingsCard>
					) : null}

					{type === "choice" ? (
						<SettingsCard>
							<StackedSetting
								label="Choices"
								description="The name members see, and the value steps receive."
							>
								<div className="grid gap-2">
									{choices.map((choice, index) => (
										<div
											key={index}
											className="flex items-center gap-2 duration-200 animate-in fade-in slide-in-from-top-1"
										>
											<input
												type="text"
												aria-label={`Choice ${index + 1} name`}
												placeholder="Name"
												className={TEXT_INPUT}
												value={String(choice.name ?? "")}
												onChange={event =>
													setChoice(
														index,
														"name",
														event.target.value
													)
												}
											/>
											<input
												type="text"
												aria-label={`Choice ${index + 1} value`}
												placeholder="value"
												className={CODE_INPUT}
												value={String(choice.value ?? "")}
												onChange={event =>
													setChoice(
														index,
														"value",
														event.target.value
													)
												}
											/>
											<RemoveButton
												label={`Remove choice ${index + 1}`}
												onClick={() =>
													set(
														"choices",
														choices.filter(
															(_, position) =>
																position !== index
														)
													)
												}
											/>
										</div>
									))}
									<AddButton
										disabled={choices.length >= MOST_ARGUMENTS}
										onClick={() =>
											set("choices", [
												...choices,
												{ name: "", value: "" }
											])
										}
									>
										<Plus aria-hidden="true" className="size-4" />
										Add choice
									</AddButton>
								</div>
							</StackedSetting>
						</SettingsCard>
					) : null}

					<SettingsCard>
						{type !== "text" ? (
							<InlineSetting
								label="Named"
								description={
									type === "boolean" ? (
										<>
											Message commands switch it on with{" "}
											<code className="font-mono text-lilac">
												--{name || "name"}
											</code>
											.
										</>
									) : (
										<>
											Message commands take it as{" "}
											<code className="font-mono text-lilac">
												--{name || "name"} value
											</code>
											, in any position.
										</>
									)
								}
							>
								<Switch
									aria-label="Named"
									checked={draft.flag === true}
									onCheckedChange={checked =>
										update({
											...draft,
											flag: checked,
											short: checked ? draft.short : null
										})
									}
								/>
							</InlineSetting>
						) : (
							<InlineSetting
								label="Takes the rest of the message"
								description="Message commands give it everything after the earlier arguments."
							>
								<span className="text-[15px] text-subtle">Always last</span>
							</InlineSetting>
						)}
						{draft.flag === true ? (
							<InlineSetting
								label="Short name"
								description={
									<>
										An optional one letter, used as{" "}
										<code className="font-mono text-lilac">
											-{String(draft.short || "x")}
										</code>
										.
									</>
								}
							>
								<input
									type="text"
									aria-label="Short name"
									className={cn(CODE_INPUT, "w-14 text-center")}
									maxLength={1}
									value={String(draft.short ?? "")}
									onChange={event =>
										set(
											"short",
											event.target.value.toLowerCase() || null
										)
									}
								/>
							</InlineSetting>
						) : null}
						{hasRange ? (
							<InlineSetting
								label={isNumeric ? "Range" : "Length"}
								description={
									isNumeric
										? "The lowest and highest values allowed."
										: "The fewest and most characters allowed."
								}
							>
								<NumberInput
									label="Minimum"
									value={draft.min}
									onChange={min => set("min", min)}
								/>
								<span aria-hidden="true" className="text-muted-foreground">
									to
								</span>
								<NumberInput
									label="Maximum"
									value={draft.max}
									onChange={max => set("max", max)}
								/>
							</InlineSetting>
						) : null}
						{draft.required !== true &&
						!["user", "member", "channel", "role"].includes(type) ? (
							<InlineSetting
								label="Default"
								description="Used when the argument is left out."
							>
								<DefaultField
									type={type}
									value={draft.default}
									onChange={next => set("default", next)}
								/>
							</InlineSetting>
						) : null}
					</SettingsCard>

					<SettingsCard>
						<MessageChoice
							kind="missing"
							label="When it's missing"
							description="A required argument was left out."
							value={messages.missing}
							catalog={catalog}
							onChange={next =>
								set("messages", { ...messages, missing: next })
							}
						/>
						<MessageChoice
							kind="invalid"
							label="When it can't be used"
							description="The value has the wrong form, or names a member, channel, or role that isn't there."
							value={messages.invalid}
							catalog={catalog}
							onChange={next =>
								set("messages", { ...messages, invalid: next })
							}
						/>
					</SettingsCard>
				</div>

				<div className="grid gap-3 border-t border-border px-6 py-4 max-sm:px-4 max-sm:py-3">
					{error ? <Issue>{error}</Issue> : null}
					<div className="flex justify-end gap-2">
						<DialogClose asChild>
							<Button variant="secondary" className="rounded-md">
								Cancel
							</Button>
						</DialogClose>
						<Button className="rounded-md" onClick={apply}>
							{isNew ? "Add argument" : "Apply"}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}

function NumberInput({
	label,
	value,
	onChange
}: {
	readonly label: string;
	readonly value: unknown;
	readonly onChange: (value: number | null) => void;
}) {
	return (
		<input
			type="number"
			aria-label={label}
			placeholder={label === "Minimum" ? "Min" : "Max"}
			className={NUMBER_INPUT}
			value={typeof value === "number" ? value : ""}
			onChange={event =>
				onChange(event.target.value === "" ? null : Number(event.target.value))
			}
		/>
	);
}

/**
 * An optional argument's default, in the form its type takes.
 */
function DefaultField({
	type,
	value,
	onChange
}: {
	readonly type: CustomCommandArgumentType;
	readonly value: unknown;
	readonly onChange: (value: unknown) => void;
}) {
	if (type === "boolean")
		return (
			<Select
				label="Default"
				value={value === true ? "true" : "false"}
				options={[
					{ value: "false", label: "No" },
					{ value: "true", label: "Yes" }
				]}
				onChange={next => onChange(next === "true" ? true : null)}
			/>
		);

	const isNumeric = type === "integer" || type === "number";

	return (
		<input
			type={isNumeric ? "number" : "text"}
			aria-label="Default"
			placeholder="None"
			className={isNumeric ? NUMBER_INPUT : cn(TEXT_INPUT, "w-48")}
			value={value === null || value === undefined ? "" : String(value)}
			onChange={event => {
				const text = event.target.value;

				onChange(text === "" ? null : isNumeric ? Number(text) : text);
			}}
		/>
	);
}

/**
 * Drops settings that don't apply to the argument's type.
 */
function cleanArgument(argument: DraftObject): DraftObject {
	const next: DraftObject = {
		...argument,
		description: String(argument.description ?? "").trim()
	};

	if (next.type !== "choice") next.choices = [];
	if (next.flag !== true) next.short = null;
	if (next.type === "text") next.flag = false;
	if (next.type !== "string" && next.type !== "text") next.autocomplete = null;

	return next;
}

/**
 * Checks an argument before Apply. Saving checks it again on the server.
 */
function checkArgument(argument: DraftObject): string | undefined {
	const name = String(argument.name ?? "");
	const choices = Array.isArray(argument.choices) ? (argument.choices as DraftObject[]) : [];
	const { min, max } = argument;

	if (!/^[a-z0-9_]{1,32}$/.test(name))
		return "Name it with 1–32 lowercase letters, numbers, and underscores.";
	if (!argument.description)
		return "Describe the argument; Discord shows it next to the option.";
	if (
		argument.short !== null &&
		argument.short !== undefined &&
		!/^[a-z]$/.test(String(argument.short))
	)
		return "Use one lowercase letter for the short name.";
	if (typeof min === "number" && typeof max === "number" && min > max)
		return "The minimum can't be above the maximum.";

	if (argument.type === "choice") {
		if (!choices.length) return "Add at least one choice.";
		if (
			choices.some(
				choice =>
					!String(choice.name ?? "").trim() || !String(choice.value ?? "").trim()
			)
		)
			return "Give every choice a name and a value.";
		if (
			argument.default !== null &&
			argument.default !== undefined &&
			!choices.some(choice => choice.value === argument.default)
		)
			return "The default must be one of the choice values.";
	}

	return undefined;
}
