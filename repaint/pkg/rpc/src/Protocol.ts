import type { InstanceRecord } from "./Transport.js";

/**
 * The wire format version. Messages with any other version are dropped.
 */
export const PROTOCOL_VERSION = 1;

/**
 * The longest ID accepted from the wire.
 */
const MAX_ID_LENGTH = 64;

/**
 * A call on its way to a service.
 */
export interface RequestEnvelope {
	/**
	 * The wire format version.
	 */
	v: typeof PROTOCOL_VERSION;

	/**
	 * A random ID the reply carries back.
	 */
	id: string;

	/**
	 * The contract's topic.
	 */
	topic: string;

	/**
	 * The request, already parsed by the caller.
	 */
	d: unknown;

	/**
	 * The caller's reply channel.
	 */
	r: string;

	/**
	 * Unix milliseconds after which the call must not start or reply.
	 */
	exp: number;
}

/**
 * A failure carried in a reply.
 */
export interface ReplyError {
	/**
	 * The error's code.
	 */
	code: string;

	/**
	 * The error's safe explanation.
	 */
	message: string;
}

/**
 * A service's answer to one call.
 */
export interface ReplyEnvelope {
	/**
	 * The wire format version.
	 */
	v: typeof PROTOCOL_VERSION;

	/**
	 * The request's ID.
	 */
	id: string;

	/**
	 * The response, when the call succeeded.
	 */
	d?: unknown;

	/**
	 * The failure, when it didn't.
	 */
	e?: ReplyError;
}

/**
 * A reply without its version and ID: the result, or the failure.
 */
export type ReplyBody = { d: unknown; e?: never } | { d?: never; e: ReplyError };

/**
 * Parses a request from the wire.
 *
 * @param raw The message as received.
 * @returns The request, or null when the message is malformed or from another version.
 */
export function parseRequest(raw: string): RequestEnvelope | null {
	const value = parseObject(raw);
	if (
		!value ||
		value.v !== PROTOCOL_VERSION ||
		!isId(value.id) ||
		typeof value.topic !== "string" ||
		typeof value.r !== "string" ||
		typeof value.exp !== "number" ||
		!("d" in value)
	)
		return null;

	return value as unknown as RequestEnvelope;
}

/**
 * Parses a reply from the wire.
 *
 * @param raw The message as received.
 * @returns The reply, or null when the message is malformed or from another version.
 */
export function parseReply(raw: string): ReplyEnvelope | null {
	const value = parseObject(raw);
	if (!value || value.v !== PROTOCOL_VERSION || !isId(value.id)) return null;
	if ("e" in value) {
		const error = value.e as Partial<ReplyError> | null;
		if (!error || typeof error.code !== "string" || typeof error.message !== "string")
			return null;
	} else if (!("d" in value)) return null;

	return value as unknown as ReplyEnvelope;
}

/**
 * Parses a registry entry.
 *
 * @param raw The stored entry.
 * @returns The record, or null when it's malformed.
 */
export function parseInstance(raw: string): InstanceRecord | null {
	const value = parseObject(raw);
	if (
		!value ||
		!isId(value.id) ||
		!Number.isInteger(value.partitionCount) ||
		!Array.isArray(value.owned) ||
		!value.owned.every(Number.isInteger) ||
		typeof value.expiresAt !== "number"
	)
		return null;

	return value as unknown as InstanceRecord;
}

/**
 * Parses JSON that must be an object.
 *
 * @param raw The text to parse.
 * @returns The object, or null.
 */
function parseObject(raw: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(raw);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/**
 * Checks an ID from the wire.
 *
 * @param value The value to check.
 * @returns Whether it's a non-empty string of bounded length.
 */
function isId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}
