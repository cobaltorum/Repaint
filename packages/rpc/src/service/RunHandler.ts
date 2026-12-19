import { onceKey } from "../Channels.js";
import type { Contract, RequestOutput, ResponseInput } from "../Contract.js";
import { RPC_ERROR_CODES, RpcError } from "../Errors.js";
import { describeIssues } from "../Issues.js";
import type { ReplyBody, RequestEnvelope } from "../Protocol.js";
import type { Transport } from "../Transport.js";
import { failure } from "./Replies.js";

/**
 * How long a run-once claim is kept.
 */
const ONCE_TTL_MS = 60_000;

/**
 * The message callers get for failures they shouldn't see the details of.
 */
const INTERNAL_MESSAGE = "The service could not complete this request.";

/**
 * What a handler receives.
 */
export interface HandlerContext<Request> {
	/**
	 * The request, parsed by the contract's schema.
	 */
	request: Request;

	/**
	 * Aborts when the call's deadline passes.
	 */
	signal: AbortSignal;

	/**
	 * Unix milliseconds after which the caller no longer waits.
	 */
	deadline: number;

	/**
	 * The partition the call was routed to, or null for unrouted calls and broadcasts.
	 */
	partition: number | null;
}

/**
 * Answers one contract.
 */
export type Handler<C extends Contract> = (
	context: HandlerContext<RequestOutput<C>>
) => ResponseInput<C> | Promise<ResponseInput<C>>;

/**
 * What running a handler needs from its service.
 */
export interface RunHandlerOptions {
	/**
	 * Claims run-once calls.
	 */
	transport: Transport;

	/**
	 * Isolates applications sharing one broker.
	 */
	namespace: string;

	/**
	 * Receives unexpected failures.
	 */
	report(error: unknown): void;
}

/**
 * Runs a call's handler and turns the outcome into a reply:
 * 1. A run-once call is skipped if another instance already claimed it.
 * 2. The request is validated again, since it crossed the wire.
 * 3. The handler runs, with a signal that aborts at the deadline.
 * 4. The response is validated, so a buggy handler can't send a malformed one.
 *
 * @param contract The contract the call's topic selected.
 * @param handler Its handler.
 * @param request The call.
 * @param partition The partition it arrived on, if any.
 * @param options The transport, namespace and error reporter.
 * @returns The reply to send, or null when another instance runs the call.
 */
export async function runHandler(
	contract: Contract,
	handler: Handler<Contract>,
	request: RequestEnvelope,
	partition: number | null,
	options: RunHandlerOptions
): Promise<ReplyBody | null> {
	if (contract.once) {
		const isClaimed = await options.transport.claim(
			onceKey(options.namespace, request.id),
			ONCE_TTL_MS
		);
		if (!isClaimed) return null;
	}

	const parsed = contract.request.safeParse(request.d);
	if (!parsed.success)
		return failure(RPC_ERROR_CODES.BadRequest, describeIssues(parsed.error.issues));

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Math.max(0, request.exp - Date.now()));

	try {
		const result = await handler({
			request: parsed.data,
			signal: controller.signal,
			deadline: request.exp,
			partition
		});

		const checked = contract.response.safeParse(result);
		if (!checked.success) {
			options.report(
				new TypeError(
					`The "${contract.topic}" handler returned a response that fails its schema: ${describeIssues(checked.error.issues)}`
				)
			);
			return failure(RPC_ERROR_CODES.Internal, INTERNAL_MESSAGE);
		}
		return { d: checked.data };
	} catch (error) {
		if (error instanceof RpcError) return failure(error.code, error.message);
		options.report(error);
		return failure(RPC_ERROR_CODES.Internal, INTERNAL_MESSAGE);
	} finally {
		clearTimeout(timer);
	}
}
