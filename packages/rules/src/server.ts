import { readFileSync } from "node:fs";
import type { CustomCommand, Guild, GuildUser } from "./Generated.js";
import type { CommandMessageKind } from "./index.js";
import type {
	Checked,
	Issue,
	MessageAttachment,
	MessageBody,
	MessageFormat,
	MessageTemplate,
	VariableDefinitions
} from "./Types.js";
import { connect, type Call } from "./Wasm.js";

let module: WebAssembly.Module | null = null;
let loaded: Call | null = null;

function call<Answer>(name: string, ...values: readonly unknown[]): Answer {
	module ??= new WebAssembly.Module(
		readFileSync(new URL("../wasm/server.wasm", import.meta.url))
	);
	loaded ??= connect(new WebAssembly.Instance(module));

	try {
		return loaded<Answer>(name, ...values);
	} catch (error) {
		// A crash can leave its memory half changed, so the next call starts from a fresh one.
		if (error instanceof WebAssembly.RuntimeError) loaded = null;
		throw error;
	}
}

/** Checks a server's settings and fills in what's missing. */
export function checkGuild(settings: unknown): Checked<Guild> {
	return call("checkGuild", settings);
}

/** Checks a user's settings and fills in what's missing. */
export function checkUser(settings: unknown): Checked<GuildUser> {
	return call("checkUser", settings);
}

/** Checks settings that were saved before, so a problem in them is a mistake. */
export function readGuild(settings: unknown): Guild {
	const checked = checkGuild(settings);
	if ("value" in checked) return checked.value;

	const issue = checked.issues[0];
	throw new Error(`The settings can't be read: ${issue?.path.join(".")}: ${issue?.message}`);
}

/** One field of some settings. */
export interface SettingsField {
	readonly path: string[];
	readonly kind: "text" | "float" | "bool" | "enum" | "json";
	readonly isList: boolean;
	readonly isNullable: boolean;
	readonly values?: readonly string[];
}

/** Every field of a server's or user's settings, except those inside lists. */
export function listFields(whose: "guild" | "user"): SettingsField[] {
	return call("listFields", whose);
}

/** Says what's wrong with the first message in the settings that can't be used. */
export function findTemplateProblem(settings: Guild): string | null {
	return call("findTemplateProblem", settings);
}

/** What goes over the plan's limits or is wrong with a dictionary. Infinity is no limit. */
export function findLimitProblems(
	settings: Guild,
	saved: Guild,
	tier: number,
	limits: Readonly<Record<string, number>>
): Issue[] {
	return call("findLimitProblems", settings, saved, tier, limits);
}

/** Which patterns can't be used, by their position. */
export function findBrokenPatterns(patterns: readonly string[]): number[] {
	return call("findBrokenPatterns", patterns);
}

/** Checks a custom command, and lists the variables each step adds to those every command has. */
export function checkCommand(command: unknown): {
	readonly issues: readonly Issue[];
	readonly scopes: Readonly<Record<string, VariableDefinitions>> | null;
} {
	return call("checkCommand", command);
}

/** Reads a custom command whose steps may still have problems. */
export function readCommand(command: unknown): Checked<CustomCommand> {
	return call("readCommand", command);
}

/** A message that custom commands can change. */
export interface CommandMessage {
	readonly variables: VariableDefinitions;
	/** The server's own messages that can stand in for it. */
	readonly responses: readonly { readonly key: string; readonly label: string }[];
	readonly defaultLabel: string;
	readonly template: MessageTemplate;
}

/** What someone who edits custom commands can choose from. */
export interface CommandCatalog {
	readonly variables: VariableDefinitions;
	readonly messages: Readonly<Record<CommandMessageKind, CommandMessage>>;
	readonly presets: readonly { readonly name: string; readonly command: CustomCommand }[];
}

let commands: CommandCatalog | null = null;

export function describeCommands(): CommandCatalog {
	return (commands ??= call<CommandCatalog>("describeCommands"));
}

/** A message that servers can change. */
export interface ResponseDetails {
	readonly key: string;
	readonly label: string;
	readonly format: MessageFormat;
	readonly template: MessageTemplate;
	readonly variables: VariableDefinitions;
	readonly attachments: Readonly<Record<string, MessageAttachment>>;
}

let responses: ReadonlyMap<string, ResponseDetails> | null = null;

/** The messages that servers can change, by key. */
export function describeResponses(): ReadonlyMap<string, ResponseDetails> {
	return (responses ??= new Map(
		call<ResponseDetails[]>("describeResponses").map(response => [response.key, response])
	));
}

/** The variables of messages about infractions, thresholds and automod matches. */
export function describeVariables(): {
	readonly infraction: VariableDefinitions;
	readonly threshold: VariableDefinitions;
	readonly automod: VariableDefinitions;
} {
	return call("describeVariables");
}

/** What a message looks like once it's filled in, or why it can't be sent. */
export type MessagePreview =
	| {
			readonly status: "ready";
			readonly body: MessageBody;
			readonly shortened: boolean;
	  }
	| { readonly status: "text"; readonly text: string }
	| { readonly status: "skipped" }
	| {
			readonly status: "invalid";
			readonly message: string;
			readonly path: readonly (string | number)[];
	  };

/** Fills in a message that's being edited. */
export function previewMessage(
	template: Readonly<Record<string, unknown>>,
	variables: Readonly<Record<string, unknown>>,
	values: Readonly<Record<string, unknown>>,
	format: MessageFormat
): MessagePreview {
	return call("preview", template, variables, values, format);
}
