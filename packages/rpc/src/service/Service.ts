import { randomUUID } from "node:crypto";

import { inboxChannel, serviceKeys } from "../Channels.js";
import type { Contract } from "../Contract.js";
import { RPC_ERROR_CODES } from "../Errors.js";
import { parseRequest, type ReplyBody, type RequestEnvelope } from "../Protocol.js";
import type { Transport } from "../Transport.js";
import { ActiveCalls } from "./ActiveCalls.js";
import { Heartbeat } from "./Heartbeat.js";
import { failure, sendReply } from "./Replies.js";
import { type Handler, runHandler } from "./RunHandler.js";

/**
 * How a service is set up.
 */
export interface MicroserviceOptions {
	/**
	 * The broker connection. The service opens it on start and releases it on stop.
	 */
	transport: Transport;

	/**
	 * Isolates applications sharing one broker. Defaults to "default".
	 */
	namespace?: string;

	/**
	 * The service's name. Defaults to the service of the first registered contract.
	 */
	service?: string;

	/**
	 * The partitions this instance answers. Required when a routed contract is registered.
	 */
	partitions?: {
		/**
		 * How many partitions the service is split into.
		 */
		count: number;

		/**
		 * The partitions this instance owns.
		 */
		owned: readonly number[];
	};

	/**
	 * How many calls may run at once before new ones are answered with BUSY. Defaults to 64.
	 */
	concurrency?: number;

	/**
	 * Larger requests are dropped unread. Defaults to 320 KiB.
	 */
	maxRequestBytes?: number;

	/**
	 * Larger responses are replaced with TOO_LARGE. Defaults to 8 MiB.
	 */
	maxResponseBytes?: number;

	/**
	 * Receives unexpected handler failures and delivery errors.
	 */
	onError?(error: unknown): void;
}

/**
 * A running set of handlers.
 */
export interface Microservice {
	/**
	 * Registers the handler for a contract.
	 *
	 * @returns The same service, for chaining.
	 * @throws If the contract belongs to another service or the topic is already registered.
	 */
	handler<C extends Contract>(contract: C, handler: Handler<C>): Microservice;

	/**
	 * Subscribes and advertises the instance.
	 *
	 * @throws If a routed contract is registered without partitions, or the transport fails.
	 */
	start(): Promise<void>;

	/**
	 * Stops taking calls, waits for running ones to reply or reach their deadline, and leaves
	 * the registry.
	 */
	stop(): Promise<void>;
}

/**
 * A registered handler and its contract.
 */
interface HandlerEntry {
	/**
	 * The contract the handler answers.
	 */
	contract: Contract;

	/**
	 * The handler.
	 */
	handler: Handler<Contract>;
}

/**
 * Creates a service that answers contracts.
 *
 * A call arrives like this:
 * 1. `start` subscribes to this instance's channels: its inbox, the broadcast channel and one
 *    channel per owned partition (Channels.ts), and advertises them (Heartbeat.ts).
 * 2. `receiveCall` gets each message, drops what it can't take, and finds the topic's handler.
 * 3. `run` has `runHandler` validate and run it (RunHandler.ts).
 * 4. `reply` publishes the result to the caller's inbox (Replies.ts).
 *
 * @param options The transport, identity, partitions and limits.
 * @returns A service to register handlers on and start.
 */
export function createMicroservice(options: MicroserviceOptions): Microservice {
	const transport = options.transport;
	const namespace = options.namespace ?? "default";
	const concurrency = options.concurrency ?? 64;
	const maxRequestBytes = options.maxRequestBytes ?? 320 * 1024;
	const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
	const report = (error: unknown) => options.onError?.(error);

	const instanceId = randomUUID();
	const handlers = new Map<string, HandlerEntry>();
	const active = new ActiveCalls();
	let service = options.service;
	// Each subscribed channel, with the partition it carries, or null.
	let channels = new Map<string, number | null>();
	let heartbeat: Heartbeat | null = null;
	let removeListener: (() => void) | null = null;
	let isRunning = false;

	validatePartitions(options.partitions);

	/**
	 * Takes one message from a subscribed channel and starts answering it.
	 */
	function receiveCall(channel: string, raw: string): void {
		if (!isRunning || !channels.has(channel) || Buffer.byteLength(raw) > maxRequestBytes)
			return;
		const request = parseRequest(raw);
		if (!request || request.exp <= Date.now()) return;

		const entry = handlers.get(request.topic);
		let work: Promise<void>;
		if (!entry)
			work = reply(
				request,
				failure(RPC_ERROR_CODES.Unavailable, `No handler answers "${request.topic}".`)
			);
		else if (active.size >= concurrency)
			work = reply(
				request,
				failure(RPC_ERROR_CODES.Busy, "The service is busy. Try again shortly.")
			);
		else work = run(entry, request, channels.get(channel)!);

		active.track(work.catch(report), request.exp);
	}

	/**
	 * Runs a call's handler and replies with the outcome.
	 */
	async function run(
		entry: HandlerEntry,
		request: RequestEnvelope,
		partition: number | null
	): Promise<void> {
		const body = await runHandler(entry.contract, entry.handler, request, partition, {
			transport,
			namespace,
			report
		});
		if (body) await reply(request, body);
	}

	/**
	 * Publishes a reply to the caller.
	 */
	function reply(request: RequestEnvelope, body: ReplyBody): Promise<void> {
		return sendReply(transport, request, body, maxResponseBytes);
	}

	const microservice: Microservice = {
		handler(contract, handler) {
			service ??= contract.service;
			if (contract.service !== service)
				throw new TypeError(
					`"${contract.topic}" belongs to the "${contract.service}" service, not "${service}".`
				);
			if (handlers.has(contract.topic))
				throw new TypeError(`"${contract.topic}" already has a handler.`);
			if (isRunning) throw new Error("Register handlers before starting the service.");

			handlers.set(contract.topic, { contract, handler: handler as Handler<Contract> });
			return microservice;
		},

		async start() {
			if (isRunning) return;
			if (!service)
				throw new Error("Register a handler or name the service before starting.");
			if (!options.partitions && [...handlers.values()].some(entry => entry.contract.route))
				throw new Error("Routed contracts need the service's partitions.");

			const keys = serviceKeys(namespace, service);
			const owned = options.partitions?.owned ?? [];
			channels = new Map<string, number | null>([
				[inboxChannel(namespace, instanceId), null],
				[keys.broadcast, null],
				...owned.map(partition => [keys.partition(partition), partition] as const)
			]);
			heartbeat = new Heartbeat({
				transport,
				registry: keys.registry,
				instanceId,
				partitionCount: options.partitions?.count ?? 0,
				owned,
				report
			});

			await transport.connect();
			removeListener = transport.onMessage(receiveCall);
			isRunning = true;
			try {
				await transport.subscribe([...channels.keys()]);
				await heartbeat.start();
			} catch (error) {
				isRunning = false;
				heartbeat.stop();
				removeListener();
				await transport.close();
				throw error;
			}
		},

		async stop() {
			if (!isRunning) return;
			isRunning = false;
			heartbeat!.stop();
			try {
				await transport.unsubscribe([...channels.keys()]);
				await active.drain();
				await heartbeat!.remove();
			} finally {
				removeListener?.();
				await transport.close();
			}
		}
	};

	return microservice;
}

/**
 * Checks the partitions a service was given.
 *
 * @param partitions The partition count and the owned partitions.
 * @throws {TypeError} When the count isn't a positive integer or an owned partition is out of
 * range.
 */
function validatePartitions(partitions: MicroserviceOptions["partitions"]): void {
	if (!partitions) return;
	const { count, owned } = partitions;
	if (!Number.isInteger(count) || count < 1)
		throw new TypeError("The partition count must be a positive integer.");
	if (owned.some(partition => !Number.isInteger(partition) || partition < 0 || partition >= count))
		throw new TypeError(`Owned partitions must be integers from 0 to ${count - 1}.`);
}
