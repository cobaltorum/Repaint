import {
	CommonResponseVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	isGuildResponseKey,
	RESPONSE_DEFINITIONS,
	ResponseTemplateSchema,
	type ResponseKey,
	type ResponseTemplate,
	type ResponseVariableDefinitions
} from "@repaint/responses";
import { z } from "zod";

/**
 * The messages Repaint sends on a custom command's behalf, outside its steps.
 */
export const CustomCommandMessageKinds = [
	"missing",
	"invalid",
	"cooldown",
	"failed",
	"done",
	"denied",
	"expired",
	"not_allowed",
	"already_pressed"
] as const;

/**
 * One of the messages Repaint sends on a custom command's behalf.
 */
export type CustomCommandMessageKind = (typeof CustomCommandMessageKinds)[number];

/**
 * A replacement for one of those messages: a server response, or a message of its own. Null
 * keeps Repaint's default.
 */
export type CustomCommandMessage = { response: string } | { template: ResponseTemplate } | null;

/**
 * The variables each message can use. Server responses qualify when they need nothing else.
 */
export const CustomCommandMessageVariables: Readonly<
	Record<CustomCommandMessageKind, ResponseVariableDefinitions>
> = {
	missing: withCommon(RESPONSE_DEFINITIONS["command.missing_argument"].variables),
	invalid: withCommon(RESPONSE_DEFINITIONS["command.invalid_argument"].variables),
	cooldown: withCommon(RESPONSE_DEFINITIONS["command.cooldown"].variables),
	failed: withCommon(RESPONSE_DEFINITIONS["command.failed"].variables),
	denied: withCommon(RESPONSE_DEFINITIONS["command.permission_denied"].variables),
	expired: withCommon(RESPONSE_DEFINITIONS["command.prompt_expired"].variables),
	not_allowed: withCommon(RESPONSE_DEFINITIONS["command.prompt_not_allowed"].variables),
	already_pressed: withCommon(RESPONSE_DEFINITIONS["command.prompt_already_pressed"].variables),
	done: withCommon({
		...ExecutorMemberVariableDefinitions,
		command_name: {
			type: "string",
			description: "The name of the command.",
			example: "review"
		}
	})
};

/**
 * The server response each message uses by default; null sends a plain "Done.".
 */
export const CustomCommandMessageDefaults: Readonly<
	Record<CustomCommandMessageKind, ResponseKey | null>
> = {
	missing: "command.missing_argument",
	invalid: "command.invalid_argument",
	cooldown: "command.cooldown",
	failed: "command.failed",
	done: null,
	denied: "command.permission_denied",
	expired: "command.prompt_expired",
	not_allowed: "command.prompt_not_allowed",
	already_pressed: "command.prompt_already_pressed"
};

/**
 * The text sent when a slash command finishes without replying and no message replaces it.
 */
export const CustomCommandDoneTemplate: ResponseTemplate = {
	content: "Done.",
	allowed_mentions: { parse: [] }
};

/**
 * A replacement for one of the messages Repaint sends on a custom command's behalf.
 */
export const CustomCommandMessageSchema = z
	.union([
		z.strictObject({
			/** The server response to send instead. */
			response: z.string().trim().min(1).max(100)
		}),
		z.strictObject({
			/** The message to send instead. */
			template: ResponseTemplateSchema
		})
	])
	.nullable()
	.default(null);

/**
 * Checks whether a server response can stand in for a message: it must exist and need no
 * variables beyond the ones the message has.
 *
 * @param kind The message.
 * @param key The server response.
 * @returns Whether the response can be used.
 */
export function isCustomCommandMessageResponse(
	kind: CustomCommandMessageKind,
	key: string
): boolean {
	if (!Object.hasOwn(RESPONSE_DEFINITIONS, key)) return false;
	if (!isGuildResponseKey(key as ResponseKey)) return false;

	const available = CustomCommandMessageVariables[kind];
	const definition = RESPONSE_DEFINITIONS[key as ResponseKey];

	return Object.keys(definition.variables).every(name => Object.hasOwn(available, name));
}

/**
 * Lists the server responses that can stand in for a message.
 *
 * @param kind The message.
 * @returns The responses' keys and names.
 */
export function listCustomCommandMessageResponses(
	kind: CustomCommandMessageKind
): { key: string; label: string }[] {
	return Object.entries(RESPONSE_DEFINITIONS)
		.filter(([key]) => isCustomCommandMessageResponse(kind, key))
		.map(([key, definition]) => ({ key, label: definition.label }));
}

/**
 * Adds the variables every response has.
 */
function withCommon(variables: ResponseVariableDefinitions): ResponseVariableDefinitions {
	return { ...CommonResponseVariableDefinitions, ...variables };
}
