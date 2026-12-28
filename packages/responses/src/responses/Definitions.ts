import { HelpResponseDefinitions } from "../definitions/Help.js";
import { PurgeResponseDefinitions } from "../definitions/Purge.js";
import { LoggingResponseDefinitions } from "../definitions/Logging.js";
import { AvatarResponseDefinitions } from "../definitions/Avatar.js";
import { SlowmodeResponseDefinitions } from "../definitions/Slowmode.js";
import { compileResponse, type CompiledResponse } from "./Compiler.js";
import { CommonResponseVariableDefinitions } from "./Variables.js";

import { BanResponseDefinitions } from "../definitions/Ban.js";
import { AuditLogResponseDefinitions } from "../definitions/AuditLog.js";
import { BanRequestResponseDefinitions } from "../definitions/BanRequest.js";
import { ClearInfractionsResponseDefinitions } from "../definitions/ClearInfractions.js";
import { ClearOpenResponseDefinitions } from "../definitions/ClearOpen.js";
import { CommandResponseDefinitions } from "../definitions/Command.js";
import { DeleteInfractionResponseDefinitions } from "../definitions/DeleteInfraction.js";
import { DetectionResponseDefinitions } from "../definitions/Detection.js";
import { EvidenceResponseDefinitions } from "../definitions/Evidence.js";
import { HighlightResponseDefinitions } from "../definitions/Highlights.js";
import { InspectInfractionResponseDefinitions } from "../definitions/InspectInfraction.js";
import { AdaptiveSlowmodeResponseDefinitions } from "../definitions/AdaptiveSlowmode.js";
import { JoinProtectionResponseDefinitions } from "../definitions/JoinProtection.js";
import { KickResponseDefinitions } from "../definitions/Kick.js";
import { LockdownResponseDefinitions } from "../definitions/Lockdown.js";
import { ListInfractionsResponseDefinitions } from "../definitions/ListInfractions.js";
import { MuteResponseDefinitions } from "../definitions/Mute.js";
import { NameFilterResponseDefinitions } from "../definitions/NameFilter.js";
import { NicknameResponseDefinitions } from "../definitions/Nickname.js";
import { NoteResponseDefinitions } from "../definitions/Notes.js";
import { PingResponseDefinitions } from "../definitions/Ping.js";
import { QuickActionResponseDefinitions } from "../definitions/QuickActions.js";
import { MessageReportResponseDefinitions } from "../definitions/Reports.js";
import { SearchMessagesResponseDefinitions } from "../definitions/SearchMessages.js";
import { UnbanResponseDefinitions } from "../definitions/Unban.js";
import { UnmuteResponseDefinitions } from "../definitions/Unmute.js";
import { MassPunishmentResponseDefinitions } from "../definitions/MassPunishments.js";
import { UpdateInfractionExpirationResponseDefinitions } from "../definitions/UpdateInfractionExpiration.js";
import { UpdateInfractionReasonResponseDefinitions } from "../definitions/UpdateInfractionReason.js";
import { UserInfoResponseDefinitions } from "../definitions/UserInfo.js";
import { WarnResponseDefinitions } from "../definitions/Warn.js";

import type {
	InferResponseVariable,
	ResponseFormat,
	ResponseTemplate,
	ResponseVariableDefinition
} from "./Types.js";

/** The complete compile-time response registry. */
export type ResponseDefinitions = typeof HelpResponseDefinitions &
	typeof PurgeResponseDefinitions &
	typeof LoggingResponseDefinitions &
	typeof AvatarResponseDefinitions &
	typeof SlowmodeResponseDefinitions &
	typeof LockdownResponseDefinitions &
	typeof NoteResponseDefinitions &
	typeof NicknameResponseDefinitions &
	typeof JoinProtectionResponseDefinitions &
	typeof AdaptiveSlowmodeResponseDefinitions &
	typeof NameFilterResponseDefinitions &
	typeof CommandResponseDefinitions &
	typeof PingResponseDefinitions &
	typeof HighlightResponseDefinitions &
	typeof QuickActionResponseDefinitions &
	typeof UserInfoResponseDefinitions &
	typeof AuditLogResponseDefinitions &
	typeof BanRequestResponseDefinitions &
	typeof DetectionResponseDefinitions &
	typeof MessageReportResponseDefinitions &
	typeof SearchMessagesResponseDefinitions &
	typeof ListInfractionsResponseDefinitions &
	typeof InspectInfractionResponseDefinitions &
	typeof UpdateInfractionReasonResponseDefinitions &
	typeof UpdateInfractionExpirationResponseDefinitions &
	typeof DeleteInfractionResponseDefinitions &
	typeof EvidenceResponseDefinitions &
	typeof ClearInfractionsResponseDefinitions &
	typeof ClearOpenResponseDefinitions &
	typeof WarnResponseDefinitions &
	typeof MuteResponseDefinitions &
	typeof KickResponseDefinitions &
	typeof BanResponseDefinitions &
	typeof UnmuteResponseDefinitions &
	typeof MassPunishmentResponseDefinitions &
	typeof UnbanResponseDefinitions;

/** The built-in configurable responses known to Repaint. */
export const RESPONSE_DEFINITIONS: ResponseDefinitions = {
	...HelpResponseDefinitions,
	...PurgeResponseDefinitions,
	...LoggingResponseDefinitions,
	...AvatarResponseDefinitions,
	...SlowmodeResponseDefinitions,
	...LockdownResponseDefinitions,
	...NoteResponseDefinitions,
	...NicknameResponseDefinitions,
	...JoinProtectionResponseDefinitions,
	...AdaptiveSlowmodeResponseDefinitions,
	...NameFilterResponseDefinitions,
	...CommandResponseDefinitions,
	...PingResponseDefinitions,
	...HighlightResponseDefinitions,
	...QuickActionResponseDefinitions,
	...UserInfoResponseDefinitions,
	...BanRequestResponseDefinitions,
	...DetectionResponseDefinitions,
	...MessageReportResponseDefinitions,
	...SearchMessagesResponseDefinitions,
	...ListInfractionsResponseDefinitions,
	...InspectInfractionResponseDefinitions,
	...UpdateInfractionReasonResponseDefinitions,
	...UpdateInfractionExpirationResponseDefinitions,
	...DeleteInfractionResponseDefinitions,
	...EvidenceResponseDefinitions,
	...ClearInfractionsResponseDefinitions,
	...ClearOpenResponseDefinitions,
	...WarnResponseDefinitions,
	...MuteResponseDefinitions,
	...KickResponseDefinitions,
	...BanResponseDefinitions,
	...UnmuteResponseDefinitions,
	...MassPunishmentResponseDefinitions,
	...UnbanResponseDefinitions,
	...AuditLogResponseDefinitions
};

/** Every response key known to Repaint. */
export type ResponseKey = keyof ResponseDefinitions;

/** Response keys whose customization belongs to an individual Discord user. */
export const UserResponseKeys = [
	"highlights.notification"
] as const satisfies readonly ResponseKey[];

/** A response key whose customization belongs to an individual Discord user. */
export type UserResponseKey = (typeof UserResponseKeys)[number];

/** A response key whose customization belongs to a Discord guild. */
export type GuildResponseKey = Exclude<ResponseKey, UserResponseKey>;

/** User-owned response keys used for constant-time ownership checks. */
const UserResponseKeySet: ReadonlySet<ResponseKey> = new Set(UserResponseKeys);

/**
 * Checks whether a response is customizable through guild configuration.
 *
 * @param key The response key to inspect.
 * @returns Whether the response belongs to guild configuration.
 */
export function isGuildResponseKey(key: ResponseKey): key is GuildResponseKey {
	return !UserResponseKeySet.has(key);
}

/** The variable definitions belonging to one response key. */
export type ResponseVariables<Key extends ResponseKey> = ResponseDefinitions[Key]["variables"];

/** The response keys that render to the text of a file instead of a message. */
export type TextResponseKey = {
	[Key in ResponseKey]: ResponseDefinitions[Key] extends { readonly format: "text" }
		? Key
		: never;
}[ResponseKey];

/** The IDs of the built-in files one response key can send. */
export type ResponseAttachmentKey<Key extends ResponseKey> = ResponseDefinitions[Key] extends {
	readonly attachments: infer Attachments;
}
	? keyof Attachments & string
	: never;

/** The runtime variables required to render one response key. */
export type ResponseRenderVariables<Key extends ResponseKey> = {
	[
		Name in Exclude<
			keyof ResponseVariables<Key>,
			keyof typeof CommonResponseVariableDefinitions
		>
	]: ResponseVariables<Key>[Name] extends ResponseVariableDefinition
		? InferResponseVariable<ResponseVariables<Key>[Name]>
		: never;
};

/** The built-in compiled response plans keyed by response definition. */
const CompiledResponseDefaults: Readonly<Record<ResponseKey, CompiledResponse>> =
	Object.fromEntries(
		Object.entries(RESPONSE_DEFINITIONS).map(([key, definition]) => [
			key,
			compileResponse(
				definition.type,
				definition.variables,
				definition.default,
				true,
				getResponseFormat(key as ResponseKey)
			)
		])
	) as Record<ResponseKey, CompiledResponse>;

/**
 * Gets whether a built-in response is a message or the text of a file.
 *
 * @param key The response key to inspect.
 * @returns The response's format.
 */
export function getResponseFormat(key: ResponseKey): ResponseFormat {
	// Only text responses declare a format, so most definitions have none to read.
	const definition = RESPONSE_DEFINITIONS[key] as { readonly format?: ResponseFormat };

	return definition.format ?? "message";
}

/**
 * Gets a built-in response definition.
 *
 * @param key The response key to resolve.
 * @returns The immutable built-in response definition.
 */
export function getResponseDefinition<Key extends ResponseKey>(key: Key): ResponseDefinitions[Key] {
	return RESPONSE_DEFINITIONS[key];
}

/**
 * Gets the variable metadata for a built-in response definition.
 *
 * @param key The response key to inspect.
 * @returns The immutable response-variable metadata.
 */
export function getResponseVariables<Key extends ResponseKey>(key: Key): ResponseVariables<Key> {
	return RESPONSE_DEFINITIONS[key].variables as ResponseVariables<Key>;
}

/**
 * Gets the shared compiled default for a response key.
 *
 * @param key The response key to resolve.
 * @returns The immutable compiled default response.
 */
export function getCompiledResponseDefault(key: ResponseKey): CompiledResponse {
	return CompiledResponseDefaults[key];
}

/**
 * Gets a detached copy of a built-in response template.
 *
 * @param key The response key to resolve.
 * @returns A mutable copy of the built-in template.
 */
export function getResponseDefaultTemplate(key: ResponseKey): ResponseTemplate {
	return structuredClone(RESPONSE_DEFINITIONS[key].default);
}
