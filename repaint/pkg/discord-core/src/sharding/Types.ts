import type { Serializable } from "node:child_process";

/**
 * A message that can be sent over a shard IPC channel.
 *
 * @remarks Node's IPC channel accepts any serializable payload, so application
 * messages use the same broad type. Values carrying Client's reserved sharding
 * scope are handled by the library's IPC protocol.
 */
export type ShardMessage = Serializable;

/**
 * The shard metadata injected into a child process by {@link ShardingManager}.
 */
export interface ShardData {
	/**
	 * The shard IDs assigned to the child process.
	 */
	shardIds: number[];

	/**
	 * The total number of shards used by the application.
	 */
	shardCount: number;
}

/**
 * Options for evaluating a serialized function in a shard process.
 */
export interface ShardEvalOptions {
	/**
	 * Serializable context passed to the evaluated function.
	 */
	context?: unknown;

	/**
	 * The number of milliseconds to wait for the shard to respond.
	 *
	 * @remarks Use `-1` to disable the response timeout.
	 */
	timeout?: number;
}

/**
 * Options for fetching a value from a shard process.
 */
export interface ShardFetchValueOptions {
	/**
	 * The number of milliseconds to wait for the shard to respond.
	 *
	 * @remarks Use `-1` to disable the response timeout.
	 */
	timeout?: number;
}

/**
 * A message reserved for communication between the sharding manager and its
 * child processes.
 *
 * @remarks Application code should send ordinary {@link ShardMessage} values
 * through `Shard#send`, `ShardConnection#send`, or
 * `ShardingManager#broadcast`. The `scope` discriminant belongs to the
 * sharding protocol.
 *
 * @internal
 */
export type ShardProtocolMessage =
	| ShardReadyMessage
	| ShardEvalMessage
	| ShardFetchValueMessage
	| ShardBroadcastEvalMessage
	| ShardFetchValuesMessage
	| ShardSuccessResponse
	| ShardErrorResponse;

/** Shared fields present on every sharding protocol message. */
type ShardProtocolMessageBase = {
	/** Identifies the value as an internal Client sharding message. */
	scope: "discord-core:sharding";
};

/** Announces that every gateway shard in a child worker has become ready. */
type ShardReadyMessage = ShardProtocolMessageBase & {
	/** The ready operation. */
	op: "ready";
};

/** Requests evaluation within one child shard. */
type ShardEvalMessage = ShardProtocolMessageBase & {
	/** The shard evaluation operation. */
	op: "eval";

	/** The request identifier. */
	nonce: string;

	/** The serialized function to evaluate. */
	script: string;

	/** Context supplied to the evaluated function. */
	context?: unknown;
};

/** Requests one property from a child shard. */
type ShardFetchValueMessage = ShardProtocolMessageBase & {
	/** The single-value fetch operation. */
	op: "fetchValue";

	/** The request identifier. */
	nonce: string;

	/** The property path to read. */
	prop: string;
};

/** Requests evaluation across managed shards. */
type ShardBroadcastEvalMessage = ShardProtocolMessageBase & {
	/** The broadcast evaluation operation. */
	op: "broadcastEval";

	/** The request identifier. */
	nonce: string;

	/** The serialized function to evaluate. */
	script: string;

	/** Context supplied to the evaluated function. */
	context?: unknown;

	/** The shard ID to target, or all shards when omitted. */
	shard?: number;
};

/** Requests one property from one or more managed shards. */
type ShardFetchValuesMessage = ShardProtocolMessageBase & {
	/** The multi-shard value fetch operation. */
	op: "fetchValues";

	/** The request identifier. */
	nonce: string;

	/** The property path to read. */
	prop: string;

	/** The shard ID to target, or all shards when omitted. */
	shard?: number;
};

/** Reports a successful sharding protocol request. */
type ShardSuccessResponse = ShardProtocolMessageBase & {
	/** The response operation. */
	op: "response";

	/** The request identifier. */
	nonce: string;

	/** Whether the request succeeded. */
	ok: true;

	/** The request result. */
	result: unknown;
};

/** Reports a failed sharding protocol request. */
type ShardErrorResponse = ShardProtocolMessageBase & {
	/** The response operation. */
	op: "response";

	/** The request identifier. */
	nonce: string;

	/** Whether the request succeeded. */
	ok: false;

	/** The serialized error message. */
	error: string;
};

/**
 * Determines whether a value is a valid message from the sharding protocol.
 *
 * @param message The value to inspect.
 * @returns Whether the value is a recognized sharding protocol message.
 *
 * @internal
 */
export function isShardProtocolMessage(message: unknown): message is ShardProtocolMessage {
	if (
		!isRecord(message) ||
		message.scope !== "discord-core:sharding" ||
		typeof message.op !== "string"
	) {
		return false;
	}

	switch (message.op) {
		case "ready":
			return true;
		case "eval":
			return hasString(message, "nonce") && hasString(message, "script");
		case "fetchValue":
			return hasString(message, "nonce") && hasString(message, "prop");
		case "broadcastEval":
			return (
				hasString(message, "nonce") &&
				hasString(message, "script") &&
				hasOptionalShard(message)
			);
		case "fetchValues":
			return (
				hasString(message, "nonce") &&
				hasString(message, "prop") &&
				hasOptionalShard(message)
			);
		case "response":
			return (
				hasString(message, "nonce") &&
				typeof message.ok === "boolean" &&
				(message.ok ? "result" in message : hasString(message, "error"))
			);
		default:
			return false;
	}
}

/**
 * Determines whether a value is a non-null object.
 *
 * @param value The value to inspect.
 * @returns Whether the value can be accessed as a property record.
 */
function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Determines whether an object property contains a string.
 *
 * @param value The object containing the property.
 * @param key The property key to inspect.
 * @returns Whether the property contains a string.
 */
function hasString(value: Record<PropertyKey, unknown>, key: PropertyKey): boolean {
	return typeof value[key] === "string";
}

/**
 * Determines whether a protocol message contains a valid optional shard ID.
 *
 * @param value The protocol message to inspect.
 * @returns Whether the shard ID is absent or an integer.
 */
function hasOptionalShard(value: Record<PropertyKey, unknown>): boolean {
	return value.shard === undefined || Number.isInteger(value.shard);
}
