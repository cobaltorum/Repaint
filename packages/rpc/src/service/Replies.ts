import { RPC_ERROR_CODES } from "../Errors.js";
import {
	PROTOCOL_VERSION,
	type ReplyBody,
	type ReplyEnvelope,
	type RequestEnvelope
} from "../Protocol.js";
import type { Transport } from "../Transport.js";

/**
 * Builds a failure reply.
 *
 * @param code The error's code.
 * @param message The error's safe explanation.
 */
export function failure(code: string, message: string): ReplyBody {
	return { e: { code, message } };
}

/**
 * Publishes a reply to the caller's inbox, unless the caller already stopped waiting. A reply
 * over the size limit is replaced with TOO_LARGE.
 *
 * @param transport Publishes the reply.
 * @param request The call being answered.
 * @param body The result or failure.
 * @param maxBytes The largest reply allowed, in bytes.
 */
export async function sendReply(
	transport: Transport,
	request: RequestEnvelope,
	body: ReplyBody,
	maxBytes: number
): Promise<void> {
	if (request.exp <= Date.now()) return;

	let raw = JSON.stringify({ v: PROTOCOL_VERSION, id: request.id, ...body });
	if (Buffer.byteLength(raw) > maxBytes)
		raw = JSON.stringify({
			v: PROTOCOL_VERSION,
			id: request.id,
			...failure(RPC_ERROR_CODES.TooLarge, "The response is too large to send.")
		} satisfies ReplyEnvelope);

	await transport.publish(request.r, raw);
}
