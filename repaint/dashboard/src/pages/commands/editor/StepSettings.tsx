import type { CustomCommandStepType } from "@repaint/config";
import {
	compileExpression,
	ExpressionError,
	type ExpressionScope,
	type ExpressionType
} from "@repaint/config/expressions";
import type { ResponseVariableDefinitions } from "@repaint/responses";
import { Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { EntityPicker } from "@/components/settings/Pickers";
import { TextChips } from "@/components/settings/Inputs";
import { Switch } from "@/components/ui/Switch";
import { useDraft } from "@/lib/Draft";
import { useRowKeys } from "@/lib/Rows";
import { LeavingRow } from "@/pages/commands/CustomCommands";
import {
	AddButton,
	CODE_INPUT,
	ExpressionField,
	InlineSetting,
	NUMBER_INPUT,
	ReferenceField,
	RemoveButton,
	Select,
	SettingsCard,
	StackedSetting,
	TEXT_INPUT,
	TemplateTextField,
	isObject,
	type DraftObject
} from "./Fields";
import { MessageField } from "./Messages";

/**
 * The results each step type provides under `steps.<name>.`.
 */
export const StepOutputs: Readonly<Partial<Record<CustomCommandStepType, readonly string[]>>> = {
	Reply: ["message.id"],
	SendMessage: ["message.id"],
	DirectMessage: ["ok", "error", "message.id"],
	EditMessage: ["ok", "error"],
	ManageMessage: ["ok", "error"],
	GetMember: ["found", "member.mention", "member.display_name", "member.joined_at"],
	GetInfractions: ["count", "infractions"],
	Lookup: ["found", "value"],
	Recall: ["found", "value"],
	Prompt: ["choice", "choice.label", "user.mention"],
	Punish: ["ok", "error", "infraction.id", "infraction.reason", "infraction.expires_at"],
	Timeout: ["ok", "error"],
	UpdateInfraction: ["ok", "error", "infraction.id", "infraction.expires_at"],
	DeleteInfraction: ["ok", "error"],
	AddRoles: ["ok", "error"],
	RemoveRoles: ["ok", "error"],
	SetNickname: ["ok", "error"]
};

/**
 * How long a prompt waits, as offered in its menu.
 */
/**
 * The punishments that take a duration. The others reject one when the command is checked.
 */
const PUNISHMENTS_WITH_DURATION: readonly string[] = ["Warn", "Mute", "Ban"];

const PromptLifetimes = [
	{ value: "60000", label: "1 minute" },
	{ value: "300000", label: "5 minutes" },
	{ value: "600000", label: "10 minutes" },
	{ value: "1800000", label: "30 minutes" },
	{ value: "3600000", label: "1 hour" },
	{ value: "21600000", label: "6 hours" },
	{ value: "86400000", label: "1 day" }
];

/**
 * The colors a prompt's buttons can have.
 */
const ButtonStyles = [
	{ value: "Primary", label: "Blurple" },
	{ value: "Secondary", label: "Gray" },
	{ value: "Success", label: "Green" },
	{ value: "Danger", label: "Red" }
];

/**
 * What each step's settings need from the panel that edits it.
 */
export interface FieldContext {
	readonly draft: DraftObject;
	readonly variables: ResponseVariableDefinitions;
	readonly set: (field: string, value: unknown) => void;
	readonly switchPunishment: (action: string) => void;
	readonly expressionError: (field: string, expectsId?: boolean) => string | undefined;
	readonly textError: (field: string) => string | undefined;
}

/**
 * The settings of one step type.
 */
export function StepSettings({
	type,
	fields
}: {
	readonly type: CustomCommandStepType;
	readonly fields: FieldContext;
}) {
	const { workspace, draft: config } = useDraft();
	const { draft, variables, set, expressionError, textError } = fields;

	const message = (
		<MessageField
			label="Message"
			value={draft.template}
			variables={variables}
			onChange={template => set("template", template)}
		/>
	);

	const reference = (field: string, label: string, kind: "user" | "channel") => (
		<StackedSetting label={label}>
			<ReferenceField
				label={label}
				kind={kind}
				value={String(draft[field] ?? "")}
				variables={variables}
				error={expressionError(field, true)}
				onChange={next => set(field, next)}
			/>
		</StackedSetting>
	);

	const expression = (
		field: string,
		label: string,
		description: ReactNode,
		placeholder?: string,
		expectsId = false
	) => (
		<StackedSetting label={label} description={description}>
			<ExpressionField
				label={label}
				value={String(draft[field] ?? "")}
				variables={variables}
				placeholder={placeholder}
				error={expressionError(field, expectsId)}
				onChange={next => set(field, next)}
			/>
		</StackedSetting>
	);

	const text = (field: string, label: string, description: ReactNode, placeholder?: string) => (
		<StackedSetting label={label} description={description}>
			<TemplateTextField
				label={label}
				value={String(draft[field] ?? "")}
				variables={variables}
				placeholder={placeholder}
				error={textError(field)}
				onChange={next => set(field, next)}
			/>
		</StackedSetting>
	);

	const failure = (
		<InlineSetting
			label="If it fails"
			description="Stopping replies with the reason. Continuing lets later steps check ok and error."
		>
			<Select
				label="If it fails"
				value={String(draft.on_error ?? "fail")}
				options={[
					{ value: "fail", label: "Stop the command" },
					{ value: "continue", label: "Continue" }
				]}
				onChange={next => set("on_error", next)}
			/>
		</InlineSetting>
	);

	const visibility = (
		<InlineSetting
			label="Visibility"
			description="Slash command replies can be private. Message command replies are always public."
		>
			<Select
				label="Visibility"
				value={
					draft.ephemeral === true
						? "private"
						: draft.ephemeral === false
							? "public"
							: "default"
				}
				options={[
					{ value: "default", label: "Command default" },
					{ value: "private", label: "Only the member" },
					{ value: "public", label: "Everyone" }
				]}
				onChange={next =>
					set("ephemeral", next === "default" ? null : next === "private")
				}
			/>
		</InlineSetting>
	);

	const scope = (
		<>
			<InlineSetting
				label="Belongs to"
				description="Values are kept per member, or once for the server."
			>
				<Select
					label="Belongs to"
					value={String(draft.scope ?? "member")}
					options={[
						{ value: "member", label: "A member" },
						{ value: "server", label: "The server" }
					]}
					onChange={next => set("scope", next)}
				/>
			</InlineSetting>
			{draft.scope !== "server" ? reference("user", "Member", "user") : null}
			{text(
				"key",
				"Key",
				"The name the value is stored under, such as reviews.",
				"reviews"
			)}
		</>
	);

	switch (type) {
		case "Reply":
			return (
				<SettingsCard>
					{message}
					{visibility}
				</SettingsCard>
			);

		case "SendMessage":
			return (
				<SettingsCard>
					{reference("channel", "Channel", "channel")}
					{message}
				</SettingsCard>
			);

		case "Fail":
			return <SettingsCard>{message}</SettingsCard>;

		case "DirectMessage":
			return (
				<SettingsCard>
					{reference("user", "Member", "user")}
					{message}
					{failure}
				</SettingsCard>
			);

		case "EditMessage":
			return (
				<SettingsCard>
					{reference("channel", "Channel", "channel")}
					{expression(
						"message",
						"Message to edit",
						"The ID of a message Repaint sent, such as a Reply step's result.",
						"steps.reply.message.id",
						true
					)}
					{message}
					{failure}
				</SettingsCard>
			);

		case "ManageMessage":
			return (
				<SettingsCard>
					<InlineSetting label="Action">
						<Select
							label="Action"
							value={String(draft.action ?? "Delete")}
							options={[
								{ value: "Delete", label: "Delete it" },
								{ value: "Pin", label: "Pin it" },
								{ value: "Unpin", label: "Unpin it" }
							]}
							onChange={next => set("action", next)}
						/>
					</InlineSetting>
					{reference("channel", "Channel", "channel")}
					{expression(
						"message",
						"Message",
						"The message's ID.",
						"steps.reply.message.id",
						true
					)}
					{failure}
				</SettingsCard>
			);

		case "SetVariable":
			return (
				<SettingsCard>
					<StackedSetting
						label="Name"
						description={`Read it later as vars.${String(draft.name || "name")}.`}
					>
						<input
							type="text"
							className={CODE_INPUT}
							aria-label="Variable name"
							value={String(draft.name ?? "")}
							autoComplete="off"
							spellCheck={false}
							onChange={event => set("name", event.target.value)}
						/>
					</StackedSetting>
					{expression(
						"value",
						"Value",
						"An expression, such as coalesce(args.amount, 1) * 2."
					)}
				</SettingsCard>
			);

		case "If":
			return (
				<SettingsCard>
					{expression(
						"condition",
						"Condition",
						"Then runs when this is true; Otherwise runs when it isn't.",
						"steps.history.count >= 3"
					)}
				</SettingsCard>
			);

		case "Switch":
			return (
				<SettingsCard>
					<SwitchFields fields={fields} />
				</SettingsCard>
			);

		case "ForEach": {
			const lists = Object.entries(variables).filter(
				([, definition]) => definition.type === "collection"
			);
			return (
				<SettingsCard>
					<InlineSetting
						label="List"
						description="The steps repeat for each of its items."
					>
						<Select
							label="List"
							value={String(draft.list ?? "")}
							options={lists.map(([name]) => ({ value: name, label: name }))}
							onChange={next => set("list", next)}
						/>
					</InlineSetting>
					<StackedSetting
						label="Item name"
						description={`Steps read each item as ${String(draft.as || "item")}.title, ${String(draft.as || "item")}.id, and so on.`}
					>
						<input
							type="text"
							className={CODE_INPUT}
							aria-label="Item name"
							value={String(draft.as ?? "")}
							autoComplete="off"
							spellCheck={false}
							onChange={event => set("as", event.target.value)}
						/>
					</StackedSetting>
					<InlineSetting
						label="At most"
						description="The most items it repeats for, up to 25."
					>
						<input
							type="number"
							className={NUMBER_INPUT}
							aria-label="At most"
							min={1}
							max={25}
							value={Number(draft.limit ?? 10)}
							onChange={event => set("limit", Number(event.target.value))}
						/>
					</InlineSetting>
				</SettingsCard>
			);
		}

		case "GetMember":
			return <SettingsCard>{reference("user", "Member", "user")}</SettingsCard>;

		case "GetInfractions":
			return (
				<SettingsCard>
					{reference("user", "Member", "user")}
					<InlineSetting
						label="Limit"
						description="How many of the newest infractions to read."
					>
						<input
							type="number"
							className={NUMBER_INPUT}
							aria-label="Limit"
							min={1}
							max={25}
							value={Number(draft.limit ?? 10)}
							onChange={event => set("limit", Number(event.target.value))}
						/>
					</InlineSetting>
					<InlineSetting
						label="Include expired"
						description="Read infractions that have expired too."
					>
						<Switch
							aria-label="Include expired"
							checked={draft.include_inactive !== false}
							onCheckedChange={checked => set("include_inactive", checked)}
						/>
					</InlineSetting>
				</SettingsCard>
			);

		case "Lookup": {
			const tables = config.commands.tables;
			return (
				<SettingsCard>
					<InlineSetting
						label="Table"
						description={
							tables.length
								? "Tables are edited under Custom commands."
								: "Create a table under Custom commands first."
						}
					>
						<Select
							label="Table"
							value={String(draft.table ?? "")}
							options={tables.map(table => ({
								value: table.name,
								label: table.name
							}))}
							onChange={next => set("table", next)}
						/>
					</InlineSetting>
					<InlineSetting
						label="Pick at random"
						description="Picks any entry, such as a magic 8-ball answer or a trivia question."
					>
						<Switch
							aria-label="Pick at random"
							checked={draft.random === true}
							onCheckedChange={checked => set("random", checked)}
						/>
					</InlineSetting>
					{draft.random === true
						? null
						: text(
								"key",
								"Key",
								"The entry to find. Keys match regardless of capitals.",
								"${args.topic}"
							)}
				</SettingsCard>
			);
		}

		case "Remember":
			return (
				<SettingsCard>
					{scope}
					<InlineSetting
						label="Stores"
						description="Adding happens all at once, so two members pressing together both count."
					>
						<Select
							label="Stores"
							value={String(draft.operation ?? "set")}
							options={[
								{ value: "set", label: "This value" },
								{ value: "add", label: "Its number plus this" }
							]}
							onChange={next => set("operation", next)}
						/>
					</InlineSetting>
					{draft.operation === "add"
						? expression(
								"value",
								"Add",
								"A number to add, such as 1. Nothing stored yet counts as 0.",
								"1"
							)
						: expression(
								"value",
								"Value",
								"What to store, such as coalesce(number(steps.seen.value), 0) + 1."
							)}
				</SettingsCard>
			);

		case "Repeat":
			return (
				<SettingsCard>
					{expression(
						"condition",
						"While",
						"Checked before each turn. The steps stop repeating once it's false.",
						"vars.winner == '' && vars.turn < 9"
					)}
					<InlineSetting
						label="At most"
						description="The most turns it repeats for, up to 50."
					>
						<input
							type="number"
							className={NUMBER_INPUT}
							aria-label="At most"
							min={1}
							max={50}
							value={Number(draft.limit ?? 10)}
							onChange={event => set("limit", Number(event.target.value))}
						/>
					</InlineSetting>
				</SettingsCard>
			);

		case "Leaderboard":
			return (
				<SettingsCard>
					{text(
						"key",
						"Key",
						"The value each member has stored under this key, such as wins. Only numbers are ranked.",
						"wins"
					)}
					<InlineSetting label="Order">
						<Select
							label="Order"
							value={String(draft.order ?? "highest")}
							options={[
								{ value: "highest", label: "Highest first" },
								{ value: "lowest", label: "Lowest first" }
							]}
							onChange={next => set("order", next)}
						/>
					</InlineSetting>
					<InlineSetting label="Members" description="How many to rank, up to 25.">
						<input
							type="number"
							className={NUMBER_INPUT}
							aria-label="Members"
							min={1}
							max={25}
							value={Number(draft.limit ?? 10)}
							onChange={event => set("limit", Number(event.target.value))}
						/>
					</InlineSetting>
				</SettingsCard>
			);

		case "Recall":
		case "Forget":
			return <SettingsCard>{scope}</SettingsCard>;

		case "Wait":
			return (
				<SettingsCard>
					<InlineSetting label="Seconds" description="Up to 10 seconds.">
						<input
							type="number"
							className={NUMBER_INPUT}
							aria-label="Seconds"
							min={0.1}
							max={10}
							step={0.1}
							value={Number(draft.delay_ms ?? 1_000) / 1_000}
							onChange={event =>
								set(
									"delay_ms",
									Math.round(Number(event.target.value) * 1_000)
								)
							}
						/>
					</InlineSetting>
				</SettingsCard>
			);

		case "Schedule":
			return (
				<SettingsCard>
					<StackedSetting
						label="Run after"
						description="Such as 10m, 2h, or 3d, up to 30 days. The command continues right away, and Repaint checks the member still has access before these steps run."
					>
						<input
							className={TEXT_INPUT}
							type="text"
							aria-label="Run after"
							placeholder="1h"
							value={String(draft.delay ?? "")}
							onChange={event => set("delay", event.target.value)}
						/>
					</StackedSetting>
				</SettingsCard>
			);

		case "Prompt":
			return <PromptFields fields={fields} message={message} visibility={visibility} />;

		case "Punish":
			return (
				<SettingsCard>
					<InlineSetting label="Punishment">
						<Select
							label="Punishment"
							value={String(draft.action ?? "Warn")}
							options={["Warn", "Mute", "Kick", "Ban", "Unmute", "Unban"].map(
								action => ({
									value: action,
									label: action
								})
							)}
							onChange={fields.switchPunishment}
						/>
					</InlineSetting>
					{reference("user", draft.action === "Unban" ? "User" : "Member", "user")}
					{text(
						"reason",
						"Reason",
						"Leave it empty for no reason.",
						"${args.reason}"
					)}
					{PUNISHMENTS_WITH_DURATION.includes(String(draft.action))
						? text(
								"duration",
								"Duration",
								"Such as 1h or ${args.duration}. Leave it empty for the server's default.",
								"1h"
							)
						: null}
					<InlineSetting
						label="Reply with the usual message"
						description="Send the server's own message for this punishment when it succeeds."
					>
						<Switch
							aria-label="Reply with the usual message"
							checked={draft.respond === true}
							onCheckedChange={checked => set("respond", checked)}
						/>
					</InlineSetting>
					{failure}
				</SettingsCard>
			);

		case "Timeout":
			return (
				<SettingsCard>
					{reference("user", "Member", "user")}
					{text(
						"duration",
						"Duration",
						"Such as 10m, up to 28 days. Leave it empty to end their timeout. No infraction is recorded.",
						"10m"
					)}
					{failure}
				</SettingsCard>
			);

		case "UpdateInfraction":
			return (
				<SettingsCard>
					{expression(
						"infraction",
						"Infraction",
						"The case's ID, such as a Punish step's result.",
						"steps.punishment.infraction.id",
						true
					)}
					{text("reason", "New reason", "Leave it empty to keep the reason.")}
					{text(
						"duration",
						"New duration",
						"Counted from now, such as 7d or permanent. Leave it empty to keep it."
					)}
					{failure}
				</SettingsCard>
			);

		case "DeleteInfraction":
			return (
				<SettingsCard>
					{expression(
						"infraction",
						"Infraction",
						"The case's ID.",
						"steps.punishment.infraction.id",
						true
					)}
					<InlineSetting
						label="Undo the punishment"
						description="Unmute or unban the member when the case is still in effect."
					>
						<Switch
							aria-label="Undo the punishment"
							checked={draft.undo !== false}
							onCheckedChange={checked => set("undo", checked)}
						/>
					</InlineSetting>
					{failure}
				</SettingsCard>
			);

		case "AddRoles":
		case "RemoveRoles":
			return (
				<SettingsCard>
					{reference("user", "Member", "user")}
					<StackedSetting label="Roles">
						<EntityPicker
							noun="role"
							label="Roles"
							value={
								Array.isArray(draft.roles) ? (draft.roles as string[]) : []
							}
							roles={workspace.roles}
							maximum={25}
							onChange={next => set("roles", next)}
						/>
					</StackedSetting>
					{failure}
				</SettingsCard>
			);

		case "SetNickname":
			return (
				<SettingsCard>
					{reference("user", "Member", "user")}
					{text("nickname", "Nickname", "Leave it empty to reset their nickname.")}
					{failure}
				</SettingsCard>
			);

		default:
			return null;
	}
}

/**
 * The message, buttons, and limits of a Prompt step. Each button's steps are edited in the flow.
 */
function PromptFields({
	fields,
	message,
	visibility
}: {
	readonly fields: FieldContext;
	readonly message: ReactNode;
	readonly visibility: ReactNode;
}) {
	const { draft, set, variables } = fields;
	const choices = Array.isArray(draft.choices) ? (draft.choices as DraftObject[]) : [];
	const isMany = draft.presses === "many";
	const isMenu = draft.input === "menu";
	const noun = isMenu ? "Option" : "Button";

	const setChoice = (index: number, next: DraftObject): void =>
		set(
			"choices",
			choices.map((entry, position) => (position === index ? next : entry))
		);

	return (
		<>
			<SettingsCard>
				{message}
				<InlineSetting
					label="Ask with"
					description={
						isMenu
							? "A dropdown menu. It fits long lists, and members can choose several options."
							: "Buttons under the message."
					}
				>
					<Select
						label="Ask with"
						value={isMenu ? "menu" : "buttons"}
						options={[
							{ value: "buttons", label: "Buttons" },
							{ value: "menu", label: "A menu" }
						]}
						onChange={next => set("input", next)}
					/>
				</InlineSetting>
				<InlineSetting
					label="Who can press"
					description="Others see a message that they can't."
				>
					<Select
						label="Who can press"
						value={String(draft.allowed ?? "executor")}
						options={[
							{ value: "executor", label: "The member who ran it" },
							{ value: "members_with_access", label: "Anyone who can run it" },
							{ value: "member", label: "A specific member" }
						]}
						onChange={next => set("allowed", next)}
					/>
				</InlineSetting>
				{draft.allowed === "member" ? (
					<StackedSetting label="Member who can press">
						<ReferenceField
							label="Member who can press"
							kind="user"
							value={String(draft.allowed_user ?? "")}
							variables={fields.variables}
							error={fields.expressionError("allowed_user", true)}
							onChange={next => set("allowed_user", next)}
						/>
					</StackedSetting>
				) : null}
				<InlineSetting
					label="Expires after"
					description={
						Number(draft.expires_after_ms ?? 600_000) > 900_000 &&
						draft.ephemeral !== false
							? "It stops working after this. Discord lets Repaint edit private replies for 15 minutes, so a private prompt that lasts longer keeps its buttons or menu; using them then says the prompt expired."
							: "Its buttons or menu stop working and are removed after this."
					}
				>
					<Select
						label="Expires after"
						value={String(draft.expires_after_ms ?? 600_000)}
						options={PromptLifetimes}
						onChange={next => set("expires_after_ms", Number(next))}
					/>
				</InlineSetting>
				<InlineSetting
					label="Presses"
					description={
						isMany
							? "Each press runs its button's steps on its own, like a vote. The command continues once the prompt closes."
							: "The first press runs its button's steps, then the command continues."
					}
				>
					<Select
						label="Presses"
						value={isMany ? "many" : "once"}
						options={[
							{ value: "once", label: "The first press" },
							{ value: "many", label: "Every press until it closes" }
						]}
						onChange={next => set("presses", next)}
					/>
				</InlineSetting>
				{isMany ? (
					<InlineSetting
						label="One press per member"
						description="Pressing again shows the already answered message."
					>
						<Switch
							aria-label="One press per member"
							checked={draft.once_per_member !== false}
							onCheckedChange={checked => set("once_per_member", checked)}
						/>
					</InlineSetting>
				) : null}
				<InlineSetting
					label="Actions after a press"
					description="Who punishments and other actions are done as. The member who ran it must still have access."
				>
					<Select
						label="Actions after a press"
						value={String(draft.act_as ?? "presser")}
						options={[
							{ value: "presser", label: "The member who pressed" },
							{ value: "executor", label: "The member who ran it" }
						]}
						onChange={next => set("act_as", next)}
					/>
				</InlineSetting>
				{visibility}
			</SettingsCard>

			<SettingsCard>
				{isMenu ? (
					<>
						<StackedSetting
							label="Placeholder"
							description="The menu's text before anything is chosen."
						>
							<input
								className={TEXT_INPUT}
								type="text"
								aria-label="Placeholder"
								placeholder="Choose an option"
								maxLength={150}
								value={String(draft.placeholder ?? "")}
								onChange={event => set("placeholder", event.target.value)}
							/>
						</StackedSetting>
						<InlineSetting
							label="Options to choose"
							description="With more than one, each chosen option's steps run in order."
						>
							<div className="flex items-center gap-2">
								<input
									type="number"
									className={NUMBER_INPUT}
									aria-label="Fewest options to choose"
									min={1}
									max={25}
									value={Number(draft.min_choices ?? 1)}
									onChange={event =>
										set("min_choices", Number(event.target.value))
									}
								/>
								<span>to</span>
								<input
									type="number"
									className={NUMBER_INPUT}
									aria-label="Most options to choose"
									min={1}
									max={25}
									value={Number(draft.max_choices ?? 1)}
									onChange={event =>
										set("max_choices", Number(event.target.value))
									}
								/>
							</div>
						</InlineSetting>
					</>
				) : (
					<InlineSetting
						label="Buttons per row"
						description="Discord shows up to 5 rows. Use 3 for a tic-tac-toe board."
					>
						<input
							type="number"
							className={NUMBER_INPUT}
							aria-label="Buttons per row"
							min={1}
							max={5}
							value={Number(draft.columns ?? 5)}
							onChange={event => set("columns", Number(event.target.value))}
						/>
					</InlineSetting>
				)}
				<InlineSetting
					label="Update in place each turn"
					description="In a Repeat or For each loop, each turn edits this prompt's message instead of sending a new one, so a board stays in one place."
				>
					<Switch
						aria-label="Update in place each turn"
						checked={draft.in_place === true}
						onCheckedChange={checked => set("in_place", checked)}
					/>
				</InlineSetting>
			</SettingsCard>

			{choices.map((choice, index) => {
				const form = isObject(choice.form) ? choice.form : null;
				const formFields =
					form && Array.isArray(form.fields) ? (form.fields as DraftObject[]) : [];
				const setForm = (next: DraftObject | null) =>
					setChoice(index, { ...choice, form: next });

				return (
					<SettingsCard key={index}>
						<div className="flex items-center justify-between">
							<span className="text-[16px] font-semibold">
								{noun} {index + 1}
							</span>
							<RemoveButton
								label={`Remove ${noun.toLowerCase()} ${index + 1}`}
								disabled={choices.length === 1}
								onClick={() =>
									set(
										"choices",
										choices.filter(
											(_, position) => position !== index
										)
									)
								}
							/>
						</div>
						<StackedSetting
							label="Label"
							description={
								isMenu
									? "The option's text. It can show variables."
									: "The text on the button. It can show variables, such as a board square's mark."
							}
						>
							<TemplateTextField
								label={`${noun} ${index + 1} label`}
								value={String(choice.label ?? "")}
								variables={variables}
								error={checkText(String(choice.label ?? ""), variables)}
								onChange={label => setChoice(index, { ...choice, label })}
							/>
						</StackedSetting>
						<StackedSetting
							label="Value"
							description={`What later steps see in the prompt's choice when it's ${isMenu ? "chosen" : "pressed"}.`}
						>
							<input
								type="text"
								className={CODE_INPUT}
								aria-label={`${noun} ${index + 1} value`}
								maxLength={32}
								value={String(choice.value ?? "")}
								onChange={event =>
									setChoice(index, {
										...choice,
										value: event.target.value.toLowerCase()
									})
								}
							/>
						</StackedSetting>
						{isMenu ? (
							<StackedSetting
								label="Description"
								description="Smaller text under the option. It can show variables."
							>
								<TemplateTextField
									label={`Option ${index + 1} description`}
									value={String(choice.description ?? "")}
									variables={variables}
									error={checkText(
										String(choice.description ?? ""),
										variables
									)}
									onChange={description =>
										setChoice(index, { ...choice, description })
									}
								/>
							</StackedSetting>
						) : (
							<>
								<InlineSetting label="Color">
									<Select
										label={`Button ${index + 1} color`}
										value={String(choice.style ?? "Secondary")}
										options={ButtonStyles}
										onChange={style =>
											setChoice(index, { ...choice, style })
										}
									/>
								</InlineSetting>
								<StackedSetting
									label="Greyed out when"
									description="Leave empty to keep it pressable, or enter a condition, such as a taken square."
								>
									<ExpressionField
										label={`Button ${index + 1} greyed out when`}
										value={String(choice.disabled ?? "")}
										variables={variables}
										placeholder="char_at(vars.board, 1) != '-'"
										error={
											String(choice.disabled ?? "").trim()
												? checkExpression(
														String(choice.disabled),
														variables,
														false
													)
												: undefined
										}
										onChange={disabled =>
											setChoice(index, { ...choice, disabled })
										}
									/>
								</StackedSetting>
								<InlineSetting
									label="Asks with a form"
									description="Opens a form first; its answers are in the prompt's results."
								>
									<Switch
										aria-label="Asks with a form"
										checked={form !== null}
										onCheckedChange={checked =>
											setForm(
												checked
													? {
															title: String(
																choice.label ||
																	"Details"
															).slice(0, 45),
															fields: [
																{
																	name: "reason",
																	label: "Reason",
																	style: "paragraph",
																	required: true,
																	placeholder:
																		"",
																	min_length:
																		null,
																	max_length:
																		null
																}
															]
														}
													: null
											)
										}
									/>
								</InlineSetting>
								{form ? (
									<StackedSetting
										label="Form"
										description="Up to five fields. Later steps read each as form.<name>."
									>
										<div className="grid gap-2">
											<input
												className={TEXT_INPUT}
												type="text"
												aria-label={`Button ${index + 1} form title`}
												placeholder="Form title"
												maxLength={45}
												value={String(form.title ?? "")}
												onChange={event =>
													setForm({
														...form,
														title: event.target.value
													})
												}
											/>
											{formFields.map((field, position) => {
												const setField = (next: DraftObject) =>
													setForm({
														...form,
														fields: formFields.map(
															(entry, other) =>
																other === position
																	? next
																	: entry
														)
													});

												return (
													<div
														className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto_auto] items-center gap-2"
														key={position}
													>
														<input
															className={TEXT_INPUT}
															type="text"
															aria-label={`Field ${position + 1} label`}
															placeholder="Label"
															maxLength={45}
															value={String(
																field.label ?? ""
															)}
															onChange={event =>
																setField({
																	...field,
																	label: event
																		.target
																		.value
																})
															}
														/>
														<input
															type="text"
															className={CODE_INPUT}
															aria-label={`Field ${position + 1} name`}
															placeholder="name"
															maxLength={32}
															value={String(
																field.name ?? ""
															)}
															onChange={event =>
																setField({
																	...field,
																	name: event.target.value.toLowerCase()
																})
															}
														/>
														<Select
															label={`Field ${position + 1} size`}
															value={String(
																field.style ??
																	"short"
															)}
															options={[
																{
																	value: "short",
																	label: "One line"
																},
																{
																	value: "paragraph",
																	label: "Paragraph"
																}
															]}
															onChange={style =>
																setField({
																	...field,
																	style
																})
															}
														/>
														<Switch
															aria-label={`Field ${position + 1} required`}
															checked={
																field.required !==
																false
															}
															onCheckedChange={required =>
																setField({
																	...field,
																	required
																})
															}
														/>
														<RemoveButton
															label={`Remove field ${position + 1}`}
															disabled={
																formFields.length ===
																1
															}
															onClick={() =>
																setForm({
																	...form,
																	fields: formFields.filter(
																		(
																			_,
																			other
																		) =>
																			other !==
																			position
																	)
																})
															}
														/>
													</div>
												);
											})}
											<AddButton
												disabled={formFields.length >= 5}
												onClick={() =>
													setForm({
														...form,
														fields: [
															...formFields,
															{
																name: `field_${formFields.length + 1}`,
																label: "",
																style: "short",
																required: true,
																placeholder: "",
																min_length: null,
																max_length: null
															}
														]
													})
												}
											>
												<Plus
													aria-hidden="true"
													className="size-4"
												/>
												Add field
											</AddButton>
										</div>
									</StackedSetting>
								) : null}
							</>
						)}
					</SettingsCard>
				);
			})}

			<AddButton
				disabled={choices.length >= 25}
				onClick={() =>
					set("choices", [
						...choices,
						{
							value: `option_${choices.length + 1}`,
							label: `Option ${choices.length + 1}`,
							style: "Secondary",
							description: "",
							disabled: "",
							form: null,
							steps: []
						}
					])
				}
			>
				<Plus aria-hidden="true" className="size-4" />
				{isMenu ? "Add option" : "Add button"}
			</AddButton>
		</>
	);
}

/**
 * The value and cases of a Switch step. The steps of each case are edited in the flow.
 */
function SwitchFields({ fields }: { readonly fields: FieldContext }) {
	const { draft, variables, set } = fields;
	const cases = Array.isArray(draft.cases) ? (draft.cases as DraftObject[]) : [];
	const valueType = inferType(String(draft.value ?? ""), variables);
	const rows = useRowKeys(cases.length);
	const [leaving, setLeaving] = useState<ReadonlySet<number>>(new Set());

	const setCase = (index: number, values: unknown[]): void =>
		set(
			"cases",
			cases.map((entry, position) =>
				position === index
					? { ...entry, values: values.map(value => coerce(value, valueType)) }
					: entry
			)
		);

	return (
		<>
			<StackedSetting
				label="Value"
				description="The first case with a matching value runs."
			>
				<ExpressionField
					label="Value"
					value={String(draft.value ?? "")}
					variables={variables}
					placeholder="args.topic"
					error={fields.expressionError("value")}
					onChange={next => set("value", next)}
				/>
			</StackedSetting>
			{/* Its own column, so cases unfold and fold away with the same gap. */}
			<div className="flex flex-col gap-3">
				{cases.map((entry, index) => {
					const key = rows.keys[index]!;

					return (
						<LeavingRow
							key={key}
							isNew={rows.isNew(key)}
							isLeaving={leaving.has(key)}
							onGone={() => {
								setLeaving(
									current =>
										new Set(
											[...current].filter(entry => entry !== key)
										)
								);
								rows.remove(index);
								set(
									"cases",
									cases.filter((_, position) => position !== index)
								);
							}}
						>
							<StackedSetting label={`Case ${index + 1}`}>
								<div className="flex items-start gap-2">
									<div className="min-w-0 flex-1">
										<TextChips
											label={`Case ${index + 1} values`}
											placeholder="Add a value"
											maximum={25}
											check={value =>
												value.length > 100
													? "Values can be up to 100 characters."
													: null
											}
											value={
												Array.isArray(entry.values)
													? entry.values.map(String)
													: []
											}
											onChange={values => setCase(index, values)}
										/>
									</div>
									<RemoveButton
										label={`Remove case ${index + 1}`}
										disabled={cases.length - leaving.size <= 1}
										onClick={() =>
											setLeaving(current =>
												new Set(current).add(key)
											)
										}
									/>
								</div>
							</StackedSetting>
						</LeavingRow>
					);
				})}
				<div>
					<AddButton
						disabled={cases.length >= 25}
						onClick={() => {
							rows.add();
							set("cases", [...cases, { values: [], steps: [] }]);
						}}
					>
						<Plus aria-hidden="true" className="size-4" />
						Add case
					</AddButton>
				</div>
			</div>
		</>
	);
}

/**
 * The fields of each step type that hold expressions or text, for validation on Apply.
 */
export function fieldsOf(
	type: CustomCommandStepType,
	draft: DraftObject
): [string, "expression" | "id" | "text"][] {
	const member: [string, "id"][] = draft.scope === "server" ? [] : [["user", "id"]];

	switch (type) {
		case "SendMessage":
			return [["channel", "id"]];
		case "SetVariable":
			return [["value", "expression"]];
		case "If":
		case "Switch":
			return [[type === "If" ? "condition" : "value", "expression"]];
		case "GetMember":
		case "GetInfractions":
		case "AddRoles":
		case "RemoveRoles":
		case "DirectMessage":
			return [["user", "id"]];
		case "SetNickname":
			return [
				["user", "id"],
				["nickname", "text"]
			];
		case "Timeout":
			return [
				["user", "id"],
				["duration", "text"]
			];
		case "Punish":
			return [
				["user", "id"],
				["reason", "text"],
				["duration", "text"]
			];
		case "EditMessage":
		case "ManageMessage":
			return [
				["channel", "id"],
				["message", "id"]
			];
		case "UpdateInfraction":
			return [
				["infraction", "id"],
				["reason", "text"],
				["duration", "text"]
			];
		case "DeleteInfraction":
			return [["infraction", "id"]];
		case "Lookup":
			return draft.random === true ? [] : [["key", "text"]];
		case "Leaderboard":
			return [["key", "text"]];
		case "Repeat":
			return [["condition", "expression"]];
		case "Prompt":
			return draft.allowed === "member" ? [["allowed_user", "id"]] : [];
		case "Remember":
			return [...member, ["key", "text"], ["value", "expression"]];
		case "Recall":
		case "Forget":
			return [...member, ["key", "text"]];
		default:
			return [];
	}
}

/**
 * Checks an expression against the variables available to it.
 *
 * @returns The problem, or undefined when it compiles.
 */
export function checkExpression(
	source: string,
	variables: ResponseVariableDefinitions,
	expectsId: boolean
): string | undefined {
	if (!source.trim()) return "Enter a value.";

	try {
		const expression = compileExpression(source, createExpressionScope(variables));
		if (expectsId && !["string", "null"].includes(expression.type.base))
			return "This needs an ID, which is text.";

		return undefined;
	} catch (error) {
		if (error instanceof ExpressionError) return error.message;
		throw error;
	}
}

/**
 * Checks that the variables in interpolated text exist. The server checks the rest.
 *
 * @returns The problem, or undefined when every variable exists.
 */
export function checkText(
	text: string,
	variables: ResponseVariableDefinitions
): string | undefined {
	for (const match of text.matchAll(/\$\{([^}]*)\}/g)) {
		const name = match[1]!.split("|")[0]!.trim();
		if (!Object.hasOwn(variables, name)) return `"${name}" isn't available here.`;
	}

	return text.includes("${") && !/\$\{[^}]*\}/.test(text)
		? "A variable is missing its closing brace."
		: undefined;
}

/**
 * Checks the settings that have no field-level check.
 *
 * @returns The problem, or undefined when the step is complete.
 */
export function checkStep(step: DraftObject): string | undefined {
	const name = /^[a-z][a-z0-9_]{0,31}$/;

	switch (step.type) {
		case "SetVariable":
			return name.test(String(step.name ?? ""))
				? undefined
				: "Name the variable with a letter, then lowercase letters, numbers, and underscores.";
		case "AddRoles":
		case "RemoveRoles":
			return Array.isArray(step.roles) && step.roles.length
				? undefined
				: "Choose at least one role.";
		case "Switch": {
			const cases = Array.isArray(step.cases) ? step.cases : [];
			return cases.every(
				entry => isObject(entry) && Array.isArray(entry.values) && entry.values.length
			)
				? undefined
				: "Give every case at least one value.";
		}
		case "GetInfractions":
		case "ForEach": {
			const limit = Number(step.limit);
			if (!(Number.isInteger(limit) && limit >= 1 && limit <= 25))
				return "Use a number from 1 to 25.";
			if (step.type === "ForEach" && !step.list) return "Choose a list.";
			if (step.type === "ForEach" && !name.test(String(step.as ?? "")))
				return "Name the item with a letter, then lowercase letters, numbers, and underscores.";
			return undefined;
		}
		case "Lookup":
			return step.table ? undefined : "Choose a table.";
		case "Repeat": {
			const limit = Number(step.limit);
			return Number.isInteger(limit) && limit >= 1 && limit <= 50
				? undefined
				: "Repeat from 1 to 50 times.";
		}
		case "Leaderboard": {
			const limit = Number(step.limit);
			return Number.isInteger(limit) && limit >= 1 && limit <= 25
				? undefined
				: "Rank from 1 to 25 members.";
		}
		case "Prompt":
			return checkPrompt(step);
		default:
			return undefined;
	}
}

/**
 * Checks a prompt's buttons and forms.
 */
function checkPrompt(step: DraftObject): string | undefined {
	const choices = Array.isArray(step.choices) ? (step.choices as DraftObject[]) : [];
	const values = new Set<string>();
	const columns = Number(step.columns ?? 5);
	const fewest = Number(step.min_choices ?? 1);
	const most = Number(step.max_choices ?? 1);

	if (step.input === "menu") {
		if (!(Number.isInteger(fewest) && Number.isInteger(most) && fewest >= 1 && most <= 25))
			return "Choose between 1 and 25 options.";
		if (fewest > most) return "The fewest options to choose can't be above the most.";
		if (most > choices.length)
			return `The menu has ${choices.length} option(s), so members can't choose more.`;
	}

	if (step.input !== "menu" && !(Number.isInteger(columns) && columns >= 1 && columns <= 5))
		return "Put 1 to 5 buttons in each row.";
	if (step.input !== "menu" && Math.ceil(choices.length / columns) > 5)
		return "Discord shows at most 5 rows of buttons. Put more buttons in each row.";

	for (const [index, choice] of choices.entries()) {
		if (!String(choice.label ?? "").trim()) return `Give button ${index + 1} a label.`;
		if (!/^[a-z0-9_]{1,32}$/.test(String(choice.value ?? "")))
			return `Give button ${index + 1} a value of lowercase letters, numbers, and underscores.`;
		if (values.has(String(choice.value)))
			return `Two buttons use the value "${String(choice.value)}".`;
		values.add(String(choice.value));

		const form = isObject(choice.form) ? choice.form : null;
		if (!form) continue;
		if (!String(form.title ?? "").trim()) return `Give button ${index + 1}'s form a title.`;

		for (const field of Array.isArray(form.fields) ? (form.fields as DraftObject[]) : []) {
			if (!String(field.label ?? "").trim())
				return `Label every field of button ${index + 1}'s form.`;
			if (!/^[a-z0-9_]{1,32}$/.test(String(field.name ?? "")))
				return `Name every field of button ${index + 1}'s form with lowercase letters, numbers, and underscores.`;
		}
	}

	return undefined;
}

/**
 * Resolves variable types for expressions, matching the server's rules.
 */
function createExpressionScope(variables: ResponseVariableDefinitions): ExpressionScope {
	return {
		resolve: (name): ExpressionType | undefined => {
			if (!Object.hasOwn(variables, name)) return undefined;

			const definition = variables[name]!;
			if (definition.type !== "collection")
				return { base: definition.type, nullable: definition.nullable === true };

			// A list whose items are only their text is a list of text, as on the server.
			const fields = Object.keys(definition.items ?? {});
			const isTextList = fields.length === 1 && fields[0] === "value";
			return { base: isTextList ? "list" : "collection", nullable: false };
		}
	};
}

/**
 * Infers an expression's value type, for typing Switch cases.
 */
function inferType(source: string, variables: ResponseVariableDefinitions): string {
	try {
		return compileExpression(source, createExpressionScope(variables)).type.base;
	} catch {
		return "string";
	}
}

/**
 * Converts a case value typed as text to the Switch value's type.
 */
function coerce(value: unknown, type: string): unknown {
	const text = String(value);
	if (type === "number" && text.trim() !== "" && Number.isFinite(Number(text)))
		return Number(text);
	if (type === "boolean" && (text === "true" || text === "false")) return text === "true";

	return text;
}

/**
 * Clears an empty step name before the step is stored.
 */
export function normalizeStep(step: DraftObject): DraftObject {
	const next = { ...step };
	if (next.id === "" || next.id === undefined) next.id = null;

	return next;
}

/**
 * Describes a message template in one line.
 *
 * @param template The message.
 * @returns Its first words, or what kind of message it is.
 */
export function describeTemplate(template: unknown): string {
	if (!isObject(template)) return "An empty message";

	const content = typeof template.content === "string" ? template.content.trim() : "";
	if (content) return content.length > 90 ? `${content.slice(0, 90)}…` : content;

	return Array.isArray(template.embeds) && template.embeds.length
		? "A message with an embed"
		: "An empty message";
}
