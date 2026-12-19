import { randomUUID } from "node:crypto";

import {
	isShardProtocolMessage,
	type ShardData,
	type ShardMessage,
	type ShardProtocolMessage
} from "./Types.js";

/**
 * Options for evaluating a function across shard processes.
 *
 * @typeParam Context The serializable context supplied to the function.
 */
export interface BroadcastEvalOptions<Context = unknown> {
	/**
	 * Serializable context passed to the evaluated function.
	 *
	 * @remarks Use this instead of closing over local variables. The manager
	 * serializes the function before sending it to another process.
	 */
	context?: Context;

	/**
	 * The shard on which to evaluate the function.
	 *
	 * @remarks Omit this value to evaluate the function on all managed shards.
	 */
	shard?: number;

	/**
	 * The number of milliseconds to wait for each shard to respond.
	 *
	 * @remarks Use `-1` to disable the response timeout.
	 */
	timeout?: number;
}

/**
 * Options for connecting a child process to its sharding manager.
 */
export interface ShardConnectionOptions {
	/**
	 * Receives failures raised while the connection handles a manager request.
	 *
	 * @param error The request failure.
	 */
	onError?: (error: unknown) => void;
}

/**
 * A child process connection to its {@link ShardingManager}.
 *
 * @remarks The application chooses the target. Evaluation and value-fetching
 * operations receive the same value.
 * @typeParam Target The application state exposed to shard operations.
 */
export interface ShardConnection<Target> {
	/** The target exposed to evaluation and value-fetching operations. */
	readonly target: Target;

	/** The shard IDs assigned to this process. */
	readonly ids: readonly number[];

	/** The first shard ID assigned to this process. */
	readonly id: number;

	/** The total number of shards used by the application. */
	readonly count: number;

	/**
	 * Detaches process listeners and rejects pending requests.
	 */
	dispose(): void;

	/**
	 * Sends an application message to the parent manager.
	 *
	 * @param message The serializable message to send.
	 * @returns A promise that resolves after Node accepts the message.
	 */
	send(message: ShardMessage): Promise<void>;

	/**
	 * Evaluates a function against the target in each selected shard worker.
	 *
	 * @remarks Supply values from the current scope through `options.context`.
	 * @typeParam Result The value returned by each shard.
	 * @typeParam Context The serializable context supplied to the function.
	 * @param script The function to evaluate.
	 * @param options Context, shard selection, and timeout options.
	 * @returns One result from each selected worker.
	 */
	broadcastEval<Result = unknown, Context = unknown>(
		script: (target: Target, context: Context) => Result | Promise<Result>,
		options?: BroadcastEvalOptions<Context>
	): Promise<Result[]>;

	/**
	 * Fetches a dot-separated property from each selected shard target.
	 *
	 * @example Fetching `"gateway.status"` reads `target.gateway.status`.
	 * @typeParam Result The type of the resolved property value.
	 * @param prop The property path to resolve.
	 * @param options Shard selection and timeout options.
	 * @returns One value from each selected worker.
	 */
	fetchValues<Result = unknown>(
		prop: string,
		options?: Pick<BroadcastEvalOptions, "shard" | "timeout">
	): Promise<Result[]>;

	/**
	 * Tells the parent manager that the child application is ready.
	 *
	 * @returns A promise that resolves after Node accepts the readiness message.
	 */
	notifyReady(): Promise<void>;
}

/**
 * Connects application state in a shard process to its parent manager.
 *
 * @param target The application state exposed to shard operations.
 * @param options Options for handling manager request failures.
 * @typeParam Target The application state exposed to shard operations.
 * @returns A shard connection, or `null` when the process lacks valid shard
 * metadata.
 */
export function connectToShardingManager<Target>(
	target: Target,
	options: ShardConnectionOptions = {}
): ShardConnection<Target> | null {
	const data = getShardData();
	if (!data) return null;

	let disposed = false;
	let nextNonce = 0;
	const requestPrefix = randomUUID();
	const pending = new Map<
		string,
		{
			resolve(value: unknown): void;
			reject(reason: unknown): void;
			timer?: NodeJS.Timeout;
		}
	>();

	/**
	 * Sends a message through the process IPC channel.
	 *
	 * @param message The serializable message to send.
	 * @returns A promise that resolves after Node accepts the message.
	 */
	function send(message: ShardMessage): Promise<void> {
		if (disposed || !process.send || process.connected === false) {
			return Promise.reject(new Error("This process has no active IPC channel."));
		}

		return new Promise((resolve, reject) => {
			process.send!(message, error => (error ? reject(error) : resolve()));
		});
	}

	/**
	 * Sends a protocol request to the parent and waits for its response.
	 *
	 * @param op The operation to perform.
	 * @param requestData The operation-specific request data.
	 * @param timeout The number of milliseconds to wait for a response.
	 * @returns The value returned by the parent manager.
	 */
	function request<Result>(
		op: "broadcastEval" | "fetchValues",
		requestData: object,
		timeout = 30_000
	): Promise<Result> {
		if (disposed) return Promise.reject(new Error("The shard connection is closed."));
		const nonce = `${requestPrefix}:${nextNonce++}`;

		return new Promise<Result>((resolve, reject) => {
			const timer =
				timeout === -1
					? undefined
					: setTimeout(() => {
							pending.delete(nonce);
							reject(
								new Error(`The parent did not respond within ${timeout}ms.`)
							);
						}, timeout);

			pending.set(nonce, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer
			});
			send({ ...requestData, nonce, op, scope: "discord-core:sharding" }).catch(error => {
				if (timer) clearTimeout(timer);
				pending.delete(nonce);
				reject(error);
			});
		});
	}

	/**
	 * Handles evaluation and value-fetching requests from the parent manager.
	 *
	 * @param message The protocol request to handle.
	 */
	async function handleRequest(message: ShardProtocolMessage): Promise<void> {
		if (message.op !== "eval" && message.op !== "fetchValue") return;

		try {
			const result =
				message.op === "eval"
					? await runEval(message.script, target, message.context)
					: getValue(target, message.prop);
			await send({
				nonce: message.nonce,
				ok: true,
				op: "response",
				result,
				scope: "discord-core:sharding"
			});
		} catch (error) {
			await send({
				error: error instanceof Error ? error.message : String(error),
				nonce: message.nonce,
				ok: false,
				op: "response",
				scope: "discord-core:sharding"
			});
		}
	}

	/**
	 * Routes a message received from the parent process.
	 *
	 * @param message The IPC message to route.
	 */
	function onMessage(message: unknown): void {
		if (disposed || !isShardProtocolMessage(message)) return;

		if (message.op === "response") {
			const pendingRequest = pending.get(message.nonce);
			if (!pendingRequest) return;
			pending.delete(message.nonce);
			if (pendingRequest.timer) clearTimeout(pendingRequest.timer);
			if (message.ok) pendingRequest.resolve(message.result);
			else pendingRequest.reject(new Error(message.error));
			return;
		}

		void handleRequest(message).catch(error => options.onError?.(error));
	}

	/**
	 * Detaches the connection from the process IPC channel.
	 */
	function dispose(): void {
		if (disposed) return;
		disposed = true;
		process.off("message", onMessage);
		process.off("disconnect", dispose);

		const error = new Error("The shard IPC channel closed.");
		for (const pendingRequest of pending.values()) {
			if (pendingRequest.timer) clearTimeout(pendingRequest.timer);
			pendingRequest.reject(error);
		}
		pending.clear();
	}

	process.on("message", onMessage);
	process.once("disconnect", dispose);

	return {
		target,
		ids: data.shardIds,
		id: data.shardIds[0] ?? 0,
		count: data.shardCount,
		dispose,
		send,
		broadcastEval<Result = unknown, Context = unknown>(
			script: (value: Target, context: Context) => Result | Promise<Result>,
			requestOptions: BroadcastEvalOptions<Context> = {}
		): Promise<Result[]> {
			return request<Result[]>(
				"broadcastEval",
				{
					context: requestOptions.context,
					script: String(script),
					shard: requestOptions.shard
				},
				requestOptions.timeout
			);
		},
		fetchValues<Result = unknown>(
			prop: string,
			requestOptions: Pick<BroadcastEvalOptions, "shard" | "timeout"> = {}
		): Promise<Result[]> {
			return request<Result[]>(
				"fetchValues",
				{ prop, shard: requestOptions.shard },
				requestOptions.timeout
			);
		},
		notifyReady(): Promise<void> {
			return send({ op: "ready", scope: "discord-core:sharding" });
		}
	};
}

/**
 * Reads grouped shard metadata from the process environment.
 *
 * @remarks `DISCORD_SHARD_IDS` contains the complete comma-separated assignment.
 * The legacy scalar `DISCORD_SHARD_ID` remains supported for single-shard workers.
 *
 * @returns Valid shard metadata, or `null` when the process does not run under
 * a sharding manager.
 */
export function getShardData(): ShardData | null {
	const count = Number(process.env.DISCORD_SHARD_COUNT);
	if (!Number.isSafeInteger(count) || count < 1) return null;

	const serializedIds = process.env.DISCORD_SHARD_IDS;
	const serializedValues = serializedIds?.split(",");
	if (serializedValues?.some(value => value.trim().length === 0)) return null;

	const ids = serializedValues
		? serializedValues.map(value => Number(value))
		: [Number(process.env.DISCORD_SHARD_ID)];

	if (
		ids.length === 0 ||
		new Set(ids).size !== ids.length ||
		ids.some(id => !Number.isSafeInteger(id) || id < 0 || id >= count)
	) {
		return null;
	}

	return { shardCount: count, shardIds: ids };
}

/**
 * Evaluates a serialized function against an application target.
 *
 * @param script The serialized function.
 * @param target The value passed as the function's first argument.
 * @param context The value passed as the function's second argument.
 * @returns The value returned by the function.
 */
async function runEval<Target>(script: string, target: Target, context: unknown) {
	// oxlint-disable-next-line no-eval
	const fn = (0, eval)(`(${script})`) as (value: Target, context: unknown) => unknown;
	return fn(target, context);
}

/**
 * Resolves a dot-separated property path against a value.
 *
 * @param target The value from which to resolve the path.
 * @param prop The dot-separated property path.
 * @returns The resolved value, or `undefined` when the path does not exist.
 */
function getValue(target: unknown, prop: string): unknown {
	return prop.split(".").reduce<unknown>((value, key) => {
		if (value === null || value === undefined) return undefined;
		return (value as Record<string, unknown>)[key];
	}, target);
}
