import { GatewayOpcodes, type GatewaySendPayload } from "@discordjs/core";

import {
	GatewayEvents,
	type GatewayCheckpoint,
	type GatewayEnvelope,
	type GatewayLifecycle
} from "../gateway/Types.js";

/**
 * The only wire protocol version understood by this release.
 */
const PROTOCOL_VERSION = 1;

/**
 * Upper bound for relay-generated session identifiers.
 */
const MAX_EPOCH_LENGTH = 128;

/**
 * Request IDs and reply channel suffixes are random UUIDs.
 */
const UUID_PATTERN = /^[a-f0-9-]{36}$/;

/**
 * Redis stream entry IDs have the form `<milliseconds>-<sequence>`.
 */
const STREAM_ID_PATTERN = /^\d+-\d+$/;

/**
 * The largest sequence part of a Redis stream entry ID.
 */
const MAX_STREAM_SEQUENCE = 18_446_744_073_709_551_615n;

/**
 * Every lifecycle notification name a relay may publish.
 */
const GATEWAY_EVENT_TYPES: ReadonlySet<unknown> = new Set(Object.values(GatewayEvents));

/**
 * Collections every checkpoint state image must contain.
 */
const CHECKPOINT_COLLECTIONS = [
	"users",
	"guilds",
	"roles",
	"members",
	"channels",
	"messages",
	"presences",
	"voiceStates"
] as const;

/**
 * Application gateway commands a worker may route through the relay. Identification,
 * resumption, and heartbeats stay private to the relay's own Discord session.
 */
const FORWARDABLE_OPCODES: ReadonlySet<unknown> = new Set([
	GatewayOpcodes.PresenceUpdate,
	GatewayOpcodes.VoiceStateUpdate,
	GatewayOpcodes.RequestGuildMembers,
	GatewayOpcodes.RequestSoundboardSounds
]);

/**
 * A Discord dispatch published by the relay.
 */
export interface DispatchFrame extends GatewayEnvelope {
	/**
	 * Identifies an ordered Discord dispatch.
	 */
	kind: "dispatch";
}

/**
 * A relay shard transition, published in order with that shard's dispatches.
 */
export interface LifecycleFrame {
	/**
	 * The protocol version.
	 */
	version: 1;

	/**
	 * Identifies a lifecycle notification.
	 */
	kind: "lifecycle";

	/**
	 * The upstream transition, without its non-serializable error.
	 */
	event: GatewayLifecycle;
}

/**
 * A relay liveness and continuity watermark.
 */
export interface HeartbeatFrame {
	/**
	 * The protocol version.
	 */
	version: 1;

	/**
	 * Identifies a relay heartbeat.
	 */
	kind: "heartbeat";

	/**
	 * The owning shard.
	 */
	shardId: number;

	/**
	 * The active Discord session generation.
	 */
	epoch: string;

	/**
	 * The latest published dispatch sequence.
	 */
	sequence: number;

	/**
	 * The upstream Discord heartbeat latency, in milliseconds.
	 */
	latency: number;
}

/**
 * Any frame published by a relay for its workers.
 */
export type RedisFrame = DispatchFrame | LifecycleFrame | HeartbeatFrame;

/**
 * Asks the relay to store a fresh checkpoint for one shard.
 */
export interface CheckpointRequestData {
	/**
	 * The requested relay operation.
	 */
	op: "checkpoint";

	/**
	 * The shard whose state is requested.
	 */
	shardId: number;
}

/**
 * Asks the relay to forward an application gateway command.
 */
export interface SendRequestData {
	/**
	 * The requested relay operation.
	 */
	op: "send";

	/**
	 * The shard that receives the command.
	 */
	shardId: number;

	/**
	 * The application gateway command.
	 */
	payload: GatewaySendPayload;
}

/**
 * Asks the relay to replace a shard's Discord session, when a worker can no longer rebuild its
 * state from the retained stream.
 */
export interface ReconnectRequestData {
	/**
	 * The requested relay operation.
	 */
	op: "reconnect";

	/**
	 * The shard whose session is replaced.
	 */
	shardId: number;

	/**
	 * The session the worker could not rebuild. The relay ignores the request once that session
	 * is gone, so several workers asking at once cause one reconnect.
	 */
	epoch: string;
}

/**
 * A control operation before correlation metadata is attached.
 */
export type RedisRequestData = CheckpointRequestData | SendRequestData | ReconnectRequestData;

/**
 * Where a shard's current Discord session begins in its stream, stored by the relay.
 */
export interface GatewaySession {
	/**
	 * The version of the serialized session contract.
	 */
	version: 1;

	/**
	 * The shard.
	 */
	shardId: number;

	/**
	 * The total number of Discord shards in this application.
	 */
	shardCount: number;

	/**
	 * The session generation.
	 */
	epoch: string;

	/**
	 * The READY dispatch's sequence.
	 */
	sequence: number;

	/**
	 * The READY dispatch's stream entry.
	 */
	streamId: string;
}

/**
 * Control requests use a private response channel and never contain Discord tokens.
 */
export type RedisRequest = RedisRequestData & {
	/**
	 * Unique request correlation ID.
	 */
	id: string;

	/**
	 * Private response channel within the configured namespace.
	 */
	reply: string;
};

/**
 * The relay's answer to one control request. Checkpoints are stored under the shard's
 * checkpoint key instead of being published, because Redis disconnects Pub/Sub subscribers
 * whose output buffers exceed `client-output-buffer-limit pubsub`.
 */
export interface RedisResponse {
	/**
	 * The correlation ID of the answered request.
	 */
	id: string;

	/**
	 * A failure description safe to share with workers, when the request failed.
	 */
	error?: string;
}

/**
 * Checks whether a gateway command may be forwarded by a worker.
 *
 * @param value The untrusted command payload.
 * @returns Whether the value is an application command the relay forwards.
 */
export function isForwardableCommand(value: unknown): value is GatewaySendPayload {
	return isRecord(value) && FORWARDABLE_OPCODES.has(value.op) && isRecord(value.d);
}

/**
 * Validates envelope continuity metadata before a dispatch reaches Client.
 *
 * @param value Untrusted JSON from the broker.
 * @returns Whether the value is an internally consistent dispatch frame.
 */
export function isDispatchFrame(value: unknown): value is DispatchFrame {
	if (!isRecord(value) || value.kind !== "dispatch") return false;

	const packet = value.packet;

	return (
		value.version === PROTOCOL_VERSION &&
		isShardId(value.shardId) &&
		isEpoch(value.epoch) &&
		isSequence(value.sequence) &&
		// Only dispatches that were left out are named around, never the one just before.
		(value.previous === undefined ||
			(isSequence(value.previous) && value.previous < value.sequence - 1)) &&
		isRecord(packet) &&
		packet.op === GatewayOpcodes.Dispatch &&
		packet.s === value.sequence &&
		typeof packet.t === "string" &&
		isRecord(packet.d)
	);
}

/**
 * Validates a relay heartbeat before it updates health or continuity tracking.
 *
 * @param value Untrusted JSON from the broker.
 * @returns Whether the value is a well-formed heartbeat frame.
 */
export function isHeartbeatFrame(value: unknown): value is HeartbeatFrame {
	if (!isRecord(value) || value.kind !== "heartbeat") return false;

	return (
		value.version === PROTOCOL_VERSION &&
		isShardId(value.shardId) &&
		isEpoch(value.epoch) &&
		isSequence(value.sequence) &&
		typeof value.latency === "number" &&
		Number.isFinite(value.latency) &&
		value.latency >= 0
	);
}

/**
 * Validates a relay lifecycle notification before it changes worker readiness.
 *
 * @param value Untrusted JSON from the broker.
 * @returns Whether the value is a well-formed lifecycle frame.
 */
export function isLifecycleFrame(value: unknown): value is LifecycleFrame {
	if (!isRecord(value) || value.kind !== "lifecycle") return false;

	const event = value.event;

	return (
		value.version === PROTOCOL_VERSION &&
		isRecord(event) &&
		GATEWAY_EVENT_TYPES.has(event.type) &&
		(event.shardId === null || isShardId(event.shardId)) &&
		(event.reason === undefined || typeof event.reason === "string") &&
		(event.cause === undefined || typeof event.cause === "string") &&
		(event.closeCode === undefined ||
			(Number.isSafeInteger(event.closeCode) &&
				(event.closeCode as number) >= 1000 &&
				(event.closeCode as number) < 5000)) &&
		(event.recovery === undefined ||
			["resume", "identify", "none", "unknown"].includes(event.recovery as string)) &&
		(event.lastHeartbeatAckAgoMs === undefined ||
			(Number.isSafeInteger(event.lastHeartbeatAckAgoMs) &&
				(event.lastHeartbeatAckAgoMs as number) >= 0)) &&
		(event.lastDispatchAgoMs === undefined ||
			(Number.isSafeInteger(event.lastDispatchAgoMs) &&
				(event.lastDispatchAgoMs as number) >= 0))
	);
}

/**
 * Parses a control request addressed to this namespace.
 *
 * @param raw The serialized request received on a shard control channel.
 * @param namespace The transport namespace whose reply channels are accepted.
 * @returns The validated request, or null when it is malformed or foreign.
 */
export function parseRequest(raw: string, namespace: string): RedisRequest | null {
	let value: unknown;

	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}

	return isRequest(value, namespace) ? value : null;
}

/**
 * Validates a relay response before it settles a pending request.
 *
 * @param value Untrusted JSON from the private reply channel.
 * @returns Whether the value is a well-formed response.
 */
export function isResponse(value: unknown): value is RedisResponse {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		(value.error === undefined || typeof value.error === "string")
	);
}

/**
 * Validates a stored session record.
 *
 * @param value The session record stored by the relay.
 * @param shardId The shard it must describe.
 * @returns Whether the record locates a session in the shard's stream.
 */
export function isSession(value: unknown, shardId: number): value is GatewaySession {
	return (
		isRecord(value) &&
		value.version === PROTOCOL_VERSION &&
		value.shardId === shardId &&
		typeof value.shardCount === "number" &&
		Number.isSafeInteger(value.shardCount) &&
		value.shardCount > shardId &&
		isEpoch(value.epoch) &&
		isSequence(value.sequence) &&
		typeof value.streamId === "string" &&
		STREAM_ID_PATTERN.test(value.streamId)
	);
}

/**
 * Returns the stream entry ID immediately before another, so an exclusive read starts at it.
 *
 * @param id A stream entry ID.
 * @returns The largest ID smaller than `id`, or `0-0`.
 */
export function previousStreamId(id: string): string {
	const [milliseconds = 0n, sequence = 0n] = id.split("-").map(part => BigInt(part));

	if (sequence > 0n) return `${milliseconds}-${sequence - 1n}`;
	if (milliseconds > 0n) return `${milliseconds - 1n}-${MAX_STREAM_SEQUENCE}`;

	return "0-0";
}

/**
 * Validates checkpoint structure and routing before native deserialization.
 *
 * @param value The checkpoint stored by the relay.
 * @param shardId The shard requested by this consumer.
 * @returns Whether the checkpoint has a usable state image and delivery boundary.
 */
export function isCheckpoint(value: unknown, shardId: number): value is GatewayCheckpoint {
	if (!isRecord(value) || !isRecord(value.state)) return false;

	const state = value.state;
	const hasStreamId =
		value.streamId === undefined ||
		(typeof value.streamId === "string" && STREAM_ID_PATTERN.test(value.streamId));

	return (
		value.version === PROTOCOL_VERSION &&
		value.shardId === shardId &&
		typeof value.shardCount === "number" &&
		Number.isSafeInteger(value.shardCount) &&
		value.shardCount > shardId &&
		isSequence(value.sequence) &&
		isEpoch(value.epoch) &&
		hasStreamId &&
		isRecord(state.user) &&
		typeof state.user.id === "string" &&
		typeof state.applicationId === "string" &&
		CHECKPOINT_COLLECTIONS.every(key => Array.isArray(state[key]))
	);
}

/**
 * Serializes a value while bounding its complete wire size.
 *
 * @param value The frame or checkpoint about to be written to Redis.
 * @param maximumBytes The configured maximum encoded size, in bytes.
 * @param message The failure description used when the value is too large.
 * @returns The encoded value.
 * @throws RangeError If the encoded value exceeds `maximumBytes`.
 */
export function encodeBounded(value: object, maximumBytes: number, message: string): string {
	const raw = JSON.stringify(value);
	if (exceedsByteLength(raw, maximumBytes)) throw new RangeError(message);

	return raw;
}

/**
 * Checks whether a string's UTF-8 encoding is longer than a limit, without encoding it when its
 * length alone decides: each UTF-16 code unit encodes to between one and three bytes.
 *
 * @param value The string.
 * @param maximumBytes The limit.
 * @returns Whether the encoded string is longer than the limit.
 */
export function exceedsByteLength(value: string, maximumBytes: number): boolean {
	if (value.length > maximumBytes) return true;
	if (value.length * 3 <= maximumBytes) return false;

	return Buffer.byteLength(value) > maximumBytes;
}

/**
 * Encodes a publication's frame, reusing the JSON the relay already produced when it has it.
 *
 * @param data The publication.
 * @param maximumBytes The largest accepted frame.
 * @param message The error message when the frame is too large.
 * @returns The serialized frame.
 * @throws RangeError If the frame is larger than the limit.
 */
export function encodePublication(
	data: { readonly frame: object; readonly encoded?: string | undefined },
	maximumBytes: number,
	message: string
): string {
	if (data.encoded === undefined) return encodeBounded(data.frame, maximumBytes, message);
	if (exceedsByteLength(data.encoded, maximumBytes)) throw new RangeError(message);

	return data.encoded;
}

/**
 * Validates request routing and the operation-specific payload.
 *
 * @param value Untrusted JSON from a shard control channel.
 * @param namespace The transport namespace whose reply channels are accepted.
 * @returns Whether the value is a request this relay may answer.
 */
function isRequest(value: unknown, namespace: string): value is RedisRequest {
	if (!isRecord(value)) return false;

	const replyPrefix = `${namespace}:reply:`;
	const hasRouting =
		typeof value.id === "string" &&
		UUID_PATTERN.test(value.id) &&
		typeof value.reply === "string" &&
		value.reply.startsWith(replyPrefix) &&
		UUID_PATTERN.test(value.reply.slice(replyPrefix.length)) &&
		isShardId(value.shardId);

	if (!hasRouting) return false;
	if (value.op === "checkpoint") return true;
	if (value.op === "reconnect") return isEpoch(value.epoch);

	return value.op === "send" && isForwardableCommand(value.payload);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isShardId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSequence(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEpoch(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_EPOCH_LENGTH;
}
