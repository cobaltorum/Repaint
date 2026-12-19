import { randomUUID } from "node:crypto";

import type { Contract } from "../Contract.js";
import { RPC_ERROR_CODES, RpcError } from "../Errors.js";
import { describeIssues } from "../Issues.js";
import { PROTOCOL_VERSION, type RequestEnvelope } from "../Protocol.js";

/**
 * A call ready to publish.
 */
export interface OutgoingRequest {
	/**
	 * The call's ID, which its reply carries back.
	 */
	id: string;

	/**
	 * The request after the contract's schema parsed it. Routes read it.
	 */
	request: unknown;

	/**
	 * The message to publish.
	 */
	raw: string;
}

/**
 * How a request is built.
 */
export interface BuildRequestOptions {
	/**
	 * Milliseconds until the deadline.
	 */
	timeout: number;

	/**
	 * The inbox the service replies to.
	 */
	replyChannel: string;

	/**
	 * The largest message allowed, in bytes.
	 */
	maxBytes: number;
}

/**
 * Validates the caller's input against the contract and builds the message.
 *
 * @param contract The contract being called.
 * @param input The caller's input.
 * @param options The deadline, reply inbox and size limit.
 * @returns The call, ready to publish.
 * @throws {RpcError} BAD_REQUEST when the timeout or input is invalid, or TOO_LARGE.
 */
export function buildRequest(
	contract: Contract,
	input: unknown,
	options: BuildRequestOptions
): OutgoingRequest {
	if (!Number.isInteger(options.timeout) || options.timeout < 1)
		throw new RpcError(RPC_ERROR_CODES.BadRequest, "The timeout must be a positive integer.");

	const parsed = contract.request.safeParse(input);
	if (!parsed.success)
		throw new RpcError(RPC_ERROR_CODES.BadRequest, describeIssues(parsed.error.issues));

	const id = randomUUID();
	const raw = JSON.stringify({
		v: PROTOCOL_VERSION,
		id,
		topic: contract.topic,
		d: parsed.data,
		r: options.replyChannel,
		exp: Date.now() + options.timeout
	} satisfies RequestEnvelope);
	if (Buffer.byteLength(raw) > options.maxBytes)
		throw new RpcError(RPC_ERROR_CODES.TooLarge, "The request is too large to send.");

	return { id, request: parsed.data, raw };
}
