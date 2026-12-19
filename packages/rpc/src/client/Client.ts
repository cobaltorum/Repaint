import { randomUUID } from "node:crypto";

import { inboxChannel, serviceKeys } from "../Channels.js";
import type { Contract, RequestInput, ResponseOutput } from "../Contract.js";
import { RPC_ERROR_CODES, RpcError } from "../Errors.js";
import { parseReply } from "../Protocol.js";
import type { Transport } from "../Transport.js";
import { PendingCalls } from "./PendingCalls.js";
import { buildRequest, type OutgoingRequest } from "./Requests.js";
import { ServiceDirectory } from "./ServiceDirectory.js";

/**
 * The deadline used when neither the call nor its contract sets one.
 */
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * How long a broadcast collects replies by default.
 */
const DEFAULT_WINDOW_MS = 500;

/**
 * How a client is set up.
 */
export interface RpcClientOptions {
	/**
	 * The broker connection. The client opens it on connect and releases it on close.
	 */
	transport: Transport;

	/**
	 * Isolates applications sharing one broker. Defaults to "default".
	 */
	namespace?: string;

	/**
	 * How many calls may wait at once. Defaults to 128.
	 */
	maxPending?: number;

	/**
	 * Larger requests are rejected with TOO_LARGE before sending. Defaults to 320 KiB.
	 */
	maxRequestBytes?: number;

	/**
	 * Larger replies are dropped unread. Defaults to 8 MiB.
	 */
	maxResponseBytes?: number;
}

/**
 * Options for one call.
 */
export interface SendOptions {
	/**
	 * Milliseconds to wait for the reply. Defaults to the contract's timeout, then 10 seconds.
	 */
	timeout?: number;

	/**
	 * Stops waiting when aborted.
	 */
	signal?: AbortSignal;
}

/**
 * Options for one broadcast.
 */
export interface BroadcastOptions {
	/**
	 * Milliseconds to collect replies for. Defaults to 500.
	 */
	window?: number;

	/**
	 * Receives each instance's failure. Failed instances are left out of the result.
	 */
	onError?(error: RpcError): void;
}

/**
 * Calls contracts on services.
 */
export interface RpcClient {
	/**
	 * Opens the transport and the reply subscription.
	 */
	connect(): Promise<void>;

	/**
	 * Calls one instance: the owner of the call's partition for routed contracts, otherwise the
	 * next live instance in turn.
	 *
	 * @returns The response.
	 * @throws {RpcError} With the handler's code, or UNAVAILABLE, TIMEOUT, BUSY, BAD_REQUEST,
	 * TOO_LARGE or INTERNAL.
	 */
	send<C extends Contract>(
		contract: C,
		input: RequestInput<C>,
		options?: SendOptions
	): Promise<ResponseOutput<C>>;

	/**
	 * Calls every live instance of the contract's service.
	 *
	 * @returns The successful responses, once every instance replied or the window ended.
	 * @throws {RpcError} BAD_REQUEST, TOO_LARGE or UNAVAILABLE before anything is sent.
	 */
	broadcast<C extends Contract>(
		contract: C,
		input: RequestInput<C>,
		options?: BroadcastOptions
	): Promise<ResponseOutput<C>[]>;

	/**
	 * Rejects waiting calls and releases the transport.
	 */
	close(): Promise<void>;
}

/**
 * Creates a client for calling services.
 *
 * A call goes like this:
 * 1. `send` validates the input and builds the message (Requests.ts).
 * 2. It starts waiting for the reply under the call's ID (PendingCalls.ts).
 * 3. It publishes the message to the owner's channel (ServiceDirectory.ts picks it).
 * 4. The service replies to this client's inbox, and `receiveReply` hands the reply to the
 *    waiting call.
 *
 * @param options The transport, namespace and limits.
 * @returns A client to connect.
 */
export function createRpcClient(options: RpcClientOptions): RpcClient {
	const transport = options.transport;
	const namespace = options.namespace ?? "default";
	const maxPending = options.maxPending ?? 128;
	const maxRequestBytes = options.maxRequestBytes ?? 320 * 1024;
	const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;

	const inbox = inboxChannel(namespace, randomUUID());
	const pending = new PendingCalls();
	const directory = new ServiceDirectory(transport, namespace);
	let cleanups: (() => void)[] = [];
	let isConnected = false;

	/**
	 * Checks that the client can take another call, then builds its message.
	 *
	 * @throws {RpcError} UNAVAILABLE, BUSY, BAD_REQUEST or TOO_LARGE.
	 */
	function prepare(contract: Contract, input: unknown, timeout: number): OutgoingRequest {
		if (!isConnected)
			throw new RpcError(RPC_ERROR_CODES.Unavailable, "The client isn't connected.");
		if (pending.size >= maxPending)
			throw new RpcError(RPC_ERROR_CODES.Busy, "Too many calls are waiting.");

		return buildRequest(contract, input, {
			timeout,
			replyChannel: inbox,
			maxBytes: maxRequestBytes
		});
	}

	/**
	 * Publishes a call to the instance that should answer it. If no one was listening, the
	 * registry may be stale, so it's read again and the call is published once more.
	 *
	 * @returns Whether an instance received the call.
	 */
	async function deliver(contract: Contract, call: OutgoingRequest): Promise<boolean> {
		for (const isFresh of [false, true]) {
			const channel = await directory.findChannel(contract, call.request, isFresh);
			if (channel && (await transport.publish(channel, call.raw)) > 0) return true;
		}
		return false;
	}

	/**
	 * Hands a reply that arrived on the inbox to the call waiting for it.
	 */
	function receiveReply(channel: string, raw: string): void {
		if (channel !== inbox || Buffer.byteLength(raw) > maxResponseBytes) return;
		const reply = parseReply(raw);
		if (reply) pending.settle(reply);
	}

	return {
		async connect() {
			if (isConnected) return;
			await transport.connect();
			cleanups = [
				transport.onMessage(receiveReply),
				transport.onDisconnect(() =>
					pending.endAll("The connection to the broker was interrupted.")
				)
			];
			try {
				await transport.subscribe([inbox]);
			} catch (error) {
				for (const cleanup of cleanups) cleanup();
				await transport.close();
				throw error;
			}
			isConnected = true;
		},

		async send(contract, input, sendOptions = {}) {
			const timeout = sendOptions.timeout ?? contract.timeout ?? DEFAULT_TIMEOUT_MS;
			const call = prepare(contract, input, timeout);
			sendOptions.signal?.throwIfAborted();

			// Wait before publishing, so a fast reply finds its call.
			const reply = pending.waitForReply<ResponseOutput<typeof contract>>(call.id, {
				topic: contract.topic,
				timeout,
				signal: sendOptions.signal
			});

			deliver(contract, call).then(
				isDelivered => {
					if (!isDelivered)
						pending.end(
							call.id,
							new RpcError(
								RPC_ERROR_CODES.Unavailable,
								`No live instance answers "${contract.topic}".`
							)
						);
				},
				error =>
					pending.end(
						call.id,
						error instanceof RpcError
							? error
							: new RpcError(RPC_ERROR_CODES.Unavailable, "The call could not be sent.")
					)
			);

			return reply;
		},

		async broadcast(contract, input, broadcastOptions = {}) {
			const window = broadcastOptions.window ?? DEFAULT_WINDOW_MS;
			const call = prepare(contract, input, window);
			const expected = (await directory.list(contract.service, true)).length;
			if (!expected) return [];

			const replies = pending.collectReplies<ResponseOutput<typeof contract>>(call.id, {
				expected,
				window,
				onError: broadcastOptions.onError
			});

			transport.publish(serviceKeys(namespace, contract.service).broadcast, call.raw).then(
				received => {
					if (!received) pending.end(call.id);
				},
				() =>
					pending.end(
						call.id,
						new RpcError(RPC_ERROR_CODES.Unavailable, "The broadcast could not be sent.")
					)
			);

			return replies;
		},

		async close() {
			if (!isConnected) return;
			isConnected = false;
			pending.endAll("The client was closed.");
			for (const cleanup of cleanups) cleanup();
			try {
				await transport.unsubscribe([inbox]);
			} finally {
				await transport.close();
			}
		}
	};
}
