import type { ResponseVariableDefinitions } from "@repaint/responses";
import { PanelsTopLeft } from "lucide-react";
import { useEffect, useState } from "react";
import { MessageEditor } from "@/components/message-editor/MessageEditor";
import {
	loadCustomCommandCatalog,
	type CustomCommandCatalog,
	type CustomCommandMessageKind
} from "@/server/Settings";
import { Select, StackedSetting, TemplateTextField, isObject, type DraftObject } from "./Fields";

let catalogRequest: Promise<CustomCommandCatalog> | null = null;

/**
 * The command editor's catalog: the base variables and each message's options. It's loaded once
 * and kept, since it's the same everywhere.
 *
 * @returns The catalog, or null while it loads.
 */
export function useCustomCommandCatalog(): CustomCommandCatalog | null {
	const [catalog, setCatalog] = useState<CustomCommandCatalog | null>(null);

	useEffect(() => {
		let isCurrent = true;

		catalogRequest ??= loadCustomCommandCatalog().catch(error => {
			catalogRequest = null;
			throw error;
		});
		void catalogRequest.then(
			next => isCurrent && setCatalog(next),
			() => undefined
		);

		return () => {
			isCurrent = false;
		};
	}, []);

	return catalog;
}

/**
 * How many embeds and component rows a message has beyond its text.
 */
function describeExtras(template: DraftObject): string | null {
	const embeds = Array.isArray(template.embeds) ? template.embeds.length : 0;
	const rows = Array.isArray(template.components) ? template.components.length : 0;
	const parts = [
		embeds ? `${embeds} ${embeds === 1 ? "embed" : "embeds"}` : "",
		rows ? `${rows} ${rows === 1 ? "row of components" : "rows of components"}` : ""
	].filter(Boolean);

	return parts.length ? parts.join(" and ") : null;
}

/**
 * A message's text, with variables. Embeds and components it already has are kept as they are.
 */
export function MessageField({
	label,
	value,
	variables,
	onChange
}: {
	readonly label: string;
	readonly value: unknown;
	readonly variables: ResponseVariableDefinitions;
	readonly onChange: (template: DraftObject) => void;
}) {
	const template = isObject(value) ? value : {};
	const extras = describeExtras(template);
	const [isEditing, setEditing] = useState(false);
	const hasPlainText = template.content === undefined || typeof template.content === "string";

	return (
		<StackedSetting
			label={label}
			description={
				extras
					? `It also has ${extras}. Open the editor to change them.`
					: "Use the { } button to add variables, or open the editor for embeds and more."
			}
		>
			{hasPlainText ? (
				<TemplateTextField
					multiline
					label={label}
					value={typeof template.content === "string" ? template.content : ""}
					variables={variables}
					placeholder="What Repaint says"
					onChange={content => onChange({ ...template, content })}
				/>
			) : null}
			<button
				type="button"
				className="inline-flex h-10 w-fit items-center gap-2 rounded-[5px] bg-secondary px-3.5 text-[15px] font-medium transition-colors hover:bg-control-hover"
				onClick={() => setEditing(true)}
			>
				<PanelsTopLeft aria-hidden="true" className="size-4 text-lilac" />
				Open message editor
			</button>
			<MessageEditor
				open={isEditing}
				onOpenChange={setEditing}
				title={label}
				template={template}
				variables={variables}
				onSave={next => onChange(next as DraftObject)}
			/>
		</StackedSetting>
	);
}

/**
 * One of the messages a command sends outside its steps: the default, one of the server's
 * responses, or a message of its own.
 */
export function MessageChoice({
	kind,
	label,
	description,
	value,
	issue,
	catalog,
	onChange
}: {
	readonly kind: CustomCommandMessageKind;
	readonly label: string;
	readonly description: string;
	readonly value: unknown;
	readonly issue?: string;
	readonly catalog: CustomCommandCatalog;
	readonly onChange: (value: DraftObject | null) => void;
}) {
	const message = catalog.messages[kind];
	const current = isObject(value) ? value : null;
	const mode = !current ? "default" : "response" in current ? "response" : "custom";

	return (
		<StackedSetting label={label} description={description} issue={issue}>
			<div className="flex flex-wrap gap-2">
				<Select
					label={`${label}: source`}
					value={mode}
					options={[
						{ value: "default", label: `Default: ${message.defaultLabel}` },
						{ value: "response", label: "A server response" },
						{ value: "custom", label: "A message of its own" }
					]}
					onChange={next => {
						if (next === "default") onChange(null);
						else if (next === "response")
							onChange({
								response: message.responses[0]?.key ?? "command.failed"
							});
						else onChange({ template: structuredClone(message.template) });
					}}
				/>
				{mode === "response" ? (
					<Select
						label={`${label}: response`}
						className="flex-1"
						value={String(current?.response ?? "")}
						options={message.responses.map(response => ({
							value: response.key,
							label: response.label
						}))}
						onChange={response => onChange({ response })}
					/>
				) : null}
			</div>
			{mode === "custom" && current ? (
				<div className="duration-200 animate-in fade-in slide-in-from-top-1">
					<MessageField
						label={`${label} message`}
						value={current.template}
						variables={message.variables}
						onChange={template => onChange({ template })}
					/>
				</div>
			) : null}
		</StackedSetting>
	);
}
