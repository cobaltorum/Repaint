import { RPC_ERROR_CODES, RpcError } from "../Errors.js";
import type { ReplyEnvelope } from "../Protocol.js";

/**
 * A call waiting for its replies.
 */
interface PendingCall {
	/**
	 * Handles one reply.
	 */
	accept(data: unknown, error: RpcError | null): void;

	/**
	 * Ends the call early: with the error, or, for a broadcast, with what it collected so far.
	 */
	end(error?: RpcError): void;
}

/**
 * How long a call waits for its reply.
 */
export interface WaitOptions {
	/**
	 * The contract's topic, named in the timeout error.
	 */
	topic: string;

	/**
	 * Milliseconds to wait before failing with TIMEOUT.
	 */
	timeout: number;

	/**
	 * Stops waiting when aborted.
	 */
	signal?: AbortSignal;
}

/**
 * How a broadcast collects its replies.
 */
export interface CollectOptions {
	/**
	 * How many replies to wait for before finishing early.
	 */
	expected: number;

	/**
	 * Milliseconds to collect replies for.
	 */
	window: number;

	/**
	 * Receives each instance's failure.
	 */
	onError?(error: RpcError): void;
}

/**
 * The calls a client sent and is still waiting on, by request ID. A reply finds its call here.
 */
export class PendingCalls {
	/**
	 * The waiting calls.
	 */
	private readonly _calls = new Map<string, PendingCall>();

	/**
	 * How many calls are waiting.
	 */
	public get size(): number {
		return this._calls.size;
	}

	/**
	 * Waits for one call's reply.
	 *
	 * @param id The call's ID.
	 * @param options The timeout and abort signal.
	 * @returns The reply's data.
	 * @throws {RpcError} The reply's error, TIMEOUT, or whatever ends the call.
	 */
	public waitForReply<T>(id: string, options: WaitOptions): Promise<T> {
		const { topic, timeout, signal } = options;

		return new Promise<T>((resolve, reject) => {
			const finish = (error: unknown, data?: unknown) => {
				if (!this._calls.delete(id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				if (error) reject(error);
				else resolve(data as T);
			};
			const onAbort = () => finish(signal!.reason);
			const timer = setTimeout(
				() =>
					finish(new RpcError(RPC_ERROR_CODES.Timeout, `"${topic}" got no reply in time.`)),
				timeout
			);

			signal?.addEventListener("abort", onAbort, { once: true });
			this._calls.set(id, {
				accept: (data, error) => finish(error, data),
				end: error =>
					finish(error ?? new RpcError(RPC_ERROR_CODES.Unavailable, "The call ended."))
			});
		});
	}

	/**
	 * Collects a broadcast's replies until every expected instance answered or the window ends.
	 *
	 * @param id The broadcast's ID.
	 * @param options How many replies to expect and for how long.
	 * @returns The successful replies' data.
	 * @throws {RpcError} Whatever ends the broadcast early with an error.
	 */
	public collectReplies<T>(id: string, options: CollectOptions): Promise<T[]> {
		const { expected, window, onError } = options;
		const replies: T[] = [];
		let answered = 0;

		return new Promise<T[]>((resolve, reject) => {
			const finish = (error?: RpcError) => {
				if (!this._calls.delete(id)) return;
				clearTimeout(timer);
				if (error) reject(error);
				else resolve(replies);
			};
			const timer = setTimeout(() => finish(), window);

			this._calls.set(id, {
				accept(data, error) {
					answered++;
					if (error) onError?.(error);
					else replies.push(data as T);
					if (answered >= expected) finish();
				},
				end: finish
			});
		});
	}

	/**
	 * Hands a reply to the call waiting for it. Replies to unknown calls are ignored.
	 *
	 * @param reply The reply that arrived.
	 */
	public settle(reply: ReplyEnvelope): void {
		this._calls
			.get(reply.id)
			?.accept(reply.d, reply.e ? new RpcError(reply.e.code, reply.e.message) : null);
	}

	/**
	 * Ends one call early.
	 *
	 * @param id The call's ID.
	 * @param error Why it ended; a broadcast without one resolves with what it collected.
	 */
	public end(id: string, error?: RpcError): void {
		this._calls.get(id)?.end(error);
	}

	/**
	 * Fails every waiting call with UNAVAILABLE.
	 *
	 * @param message Why the calls ended.
	 */
	public endAll(message: string): void {
		for (const call of this._calls.values())
			call.end(new RpcError(RPC_ERROR_CODES.Unavailable, message));
	}
}
