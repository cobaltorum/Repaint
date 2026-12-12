import { randomUUID } from "node:crypto";
import type { GatewaySendPayload } from "@discordjs/core";
import type { Redis } from "ioredis";

import {
	GatewayEvents,
	type Gateway,
	type GatewayCheckpoint,
	type GatewayContext,
	type GatewayEnvelope
} from "../gateway/Types.js";
import { publishIfOwner } from "./Leases.js";
import {
	isCheckpoint,
	isDispatchFrame,
	isForwardableCommand,
	isHeartbeatFrame,
	isLifecycleFrame,
	isResponse,
	type DispatchFrame,
	type HeartbeatFrame,
	type LifecycleFrame,
	type RedisFrame,
	type RedisRequestData,
	encodePublication,
	exceedsByteLength
} from "./Protocol.js";

const MEBIBYTE = 1024 * 1024;

const DEFAULT_MAX_QUEUED_EVENTS = 10_000;
const DEFAULT_MAX_QUEUED_BYTES = 64 * MEBIBYTE;
const DEFAULT_MAX_PAYLOAD_BYTES = 8 * MEBIBYTE;
const DEFAULT_MAX_CHECKPOINT_BYTES = 256 * MEBIBYTE;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;

/**
 * The longest delay between checks for an expired relay heartbeat.
 */
const MAX_HEALTH_CHECK_INTERVAL_MS = 5_000;

const NAMESPACE_PATTERN = /^[a-zA-Z0-9:_-]{1,128}$/;

const SYNCHRONIZATION_INTERRUPTED_MESSAGE = "Redis gateway synchronization was interrupted.";

/**
 * Redis connectivity, routing, and bounded recovery controls shared by both adapters.
 */
export interface RedisGatewayOptions {
	/**
	 * An existing ioredis connection. The adapter owns duplicates, never this connection.
	 */
	redis: Redis;

	/**
	 * A unique namespace shared only by this application's relay and workers.
	 */
	namespace: string;

	/**
	 * The shards consumed by this worker. Relay shard assignments come from its gateway.
	 */
	shardIds?: number[];

	/**
	 * Maximum buffered dispatch count while restoring state.
	 *
	 * @default 10_000
	 */
	maxQueuedEvents?: number;

	/**
	 * Maximum serialized bytes buffered during synchronization.
	 *
	 * @default 64 MiB
	 */
	maxQueuedBytes?: number;

	/**
	 * Maximum size of one Pub/Sub frame or control request. Keep it below the Redis
	 * `client-output-buffer-limit pubsub` hard limit, which defaults to 32 MB.
	 *
	 * @default 8 MiB
	 */
	maxPayloadBytes?: number;

	/**
	 * Maximum size of one stored checkpoint. Checkpoints are read with GET, not Pub/Sub.
	 *
	 * @default 256 MiB
	 */
	maxCheckpointBytes?: number;

	/**
	 * Timeout for checkpoint and outbound command requests, in milliseconds. Stored
	 * checkpoints expire after the same duration.
	 *
	 * @default 10_000
	 */
	timeoutMs?: number;

	/**
	 * Delay before reconnecting and synchronizing again, in milliseconds.
	 *
	 * @default 1_000
	 */
	retryDelayMs?: number;

	/**
	 * Time without relay heartbeats before declaring state stale, in milliseconds.
	 *
	 * @default 20_000
	 */
	healthTimeoutMs?: number;
}

/**
 * Transport settings after defaults are applied.
 */
export type ResolvedRedisGatewayOptions = Required<Omit<RedisGatewayOptions, "shardIds">> &
	Pick<RedisGatewayOptions, "shardIds">;

/**
 * A frame a relay is publishing, with the lease that fences it.
 */
export interface RelayPublication {
	/**
	 * The relay's owned publisher connection.
	 */
	redis: Redis;

	/**
	 * The frame being published.
	 */
	frame: RedisFrame;

	/**
	 * The shard that owns the frame.
	 */
	shardId: number;

	/**
	 * The relay's lease owner token.
	 */
	owner: string;

	/**
	 * The frame already serialized, when the relay has it, so it isn't serialized twice.
	 */
	encoded?: string;
}

/**
 * One accepted delivery boundary for a shard.
 */
interface Cursor {
	/**
	 * The Discord session generation.
	 */
	epoch: string;

	/**
	 * The most recently applied dispatch sequence.
	 */
	sequence: number;
}

/**
 * A request awaiting the relay's response.
 */
interface PendingRequest {
	resolve: () => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Consumes gateway events published by a {@link GatewayRelay} through Redis.
 *
 * Workers subscribe before requesting a checkpoint, buffer live dispatches while the checkpoint
 * is restored, and enforce epoch and sequence continuity on every dispatch afterwards.
 */
export abstract class RedisGateway implements Gateway {
	/**
	 * Validated, shared transport settings.
	 */
	public readonly options: ResolvedRedisGatewayOptions;

	/**
	 * The owner receiving gateway callbacks.
	 */
	protected context: GatewayContext | null = null;

	/**
	 * Commands and checkpoint requests use this owned connection.
	 */
	protected publisher: Redis | null = null;

	/**
	 * Live frames and private replies use this owned subscription.
	 */
	protected subscriber: Redis | null = null;

	/**
	 * Accepted per-shard sequence boundaries.
	 */
	protected readonly cursors = new Map<number, Cursor>();

	/**
	 * Connection-generation counter invalidating obsolete asynchronous work.
	 */
	protected generation = 0;

	/**
	 * The shards this connection generation consumes.
	 */
	private _shardIds: ReadonlySet<number> = new Set();

	/**
	 * Pending dispatches during the subscribe/checkpoint handoff.
	 */
	private readonly _buffer: GatewayEnvelope[] = [];

	/**
	 * Serialized size of the pending dispatch buffer.
	 */
	private _bufferBytes = 0;

	/**
	 * Whether startup has restored every assigned shard.
	 */
	private _synchronized = false;

	/**
	 * Shards whose relay reported a disconnect or resynchronization that has not completed yet.
	 */
	private readonly _unavailableShardIds = new Set<number>();

	/**
	 * Private request response channel, unique to this connection generation.
	 */
	private _reply = "";

	/**
	 * Outstanding requests, removed on response, timeout, or disconnect.
	 */
	private readonly _pending = new Map<string, PendingRequest>();

	/**
	 * Last observed relay heartbeat time for each assigned shard.
	 */
	private readonly _heartbeats = new Map<number, number>();

	/**
	 * Scheduled recovery attempt, when the adapter is disconnected.
	 */
	private _retry: ReturnType<typeof setTimeout> | null = null;

	/**
	 * Watches for silent relay failures even when no dispatches arrive.
	 */
	private _health: ReturnType<typeof setInterval> | null = null;

	/**
	 * Whether destroy has stopped automatic recovery.
	 */
	private _stopped = true;

	/**
	 * Validates routing and queue bounds without opening any connections.
	 *
	 * @param options Redis connection and transport limits.
	 * @throws Error If the namespace contains unsupported characters.
	 * @throws RangeError If a limit is not a positive safe integer.
	 */
	public constructor(options: RedisGatewayOptions) {
		if (!NAMESPACE_PATTERN.test(options.namespace)) {
			throw new Error(
				"Provide a non-empty Redis gateway namespace using letters, digits, colons, underscores, or dashes."
			);
		}

		this.options = {
			maxQueuedEvents: DEFAULT_MAX_QUEUED_EVENTS,
			maxQueuedBytes: DEFAULT_MAX_QUEUED_BYTES,
			maxPayloadBytes: DEFAULT_MAX_PAYLOAD_BYTES,
			maxCheckpointBytes: DEFAULT_MAX_CHECKPOINT_BYTES,
			timeoutMs: DEFAULT_TIMEOUT_MS,
			retryDelayMs: DEFAULT_RETRY_DELAY_MS,
			healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
			...options
		};

		const limitKeys = [
			"maxQueuedEvents",
			"maxQueuedBytes",
			"maxPayloadBytes",
			"maxCheckpointBytes",
			"timeoutMs",
			"retryDelayMs",
			"healthTimeoutMs"
		] as const;

		for (const key of limitKeys) {
			const value = this.options[key];
			if (!Number.isSafeInteger(value) || value <= 0) {
				throw new RangeError(`${key} must be a positive safe integer.`);
			}
		}
	}

	/**
	 * Resolves a namespaced shard key. Hash tags keep one shard's Redis keys together.
	 *
	 * @param shardId The Discord shard.
	 * @param suffix The key or channel purpose.
	 * @returns A key compatible with Redis Cluster slot boundaries.
	 */
	public key(shardId: number, suffix: string): string {
		return `${this.options.namespace}:{shard:${shardId}}:${suffix}`;
	}

	/**
	 * Creates an owned connection that fails pending commands instead of replaying them later.
	 *
	 * @returns A connected ioredis duplicate.
	 */
	public async duplicate(): Promise<Redis> {
		const redis = this.options.redis.duplicate({
			lazyConnect: true,
			enableOfflineQueue: false,
			maxRetriesPerRequest: 0,
			retryStrategy: () => null,
			autoResubscribe: false,
			autoResendUnfulfilledCommands: false
		});

		// Connection failures surface through rejected commands and the "end" event.
		redis.on("error", () => undefined);

		try {
			await redis.connect();
		} catch (error) {
			redis.disconnect();
			throw error;
		}

		return redis;
	}

	/**
	 * Subscribes before requesting state so the checkpoint boundary cannot lose live packets.
	 *
	 * @param context The consuming Client instance.
	 * @throws Error If the relay is unreachable or synchronization is interrupted.
	 */
	public async connect(context: GatewayContext): Promise<void> {
		if (!this._stopped) throw new Error("This Redis gateway already has an owner.");

		this._stopped = false;
		this.context = context;

		await this._connect();
	}

	/**
	 * Forwards an application gateway command without transferring the bot token.
	 *
	 * @param shardId The assigned shard receiving the command.
	 * @param payload The outbound application gateway payload.
	 */
	public async send(shardId: number, payload: GatewaySendPayload): Promise<void> {
		if (!this._synchronized || !this.cursors.has(shardId)) {
			throw new Error("The Redis gateway shard is not synchronized.");
		}

		if (!isForwardableCommand(payload)) {
			throw new Error("This gateway opcode cannot be forwarded by a worker.");
		}

		await this.request({ op: "send", shardId, payload });
	}

	/**
	 * Stops automatic recovery and releases every owned connection.
	 */
	public async destroy(): Promise<void> {
		this._stopped = true;
		this.generation++;

		if (this._retry) clearTimeout(this._retry);
		this._retry = null;

		this._close();
		this._buffer.length = 0;
		this._bufferBytes = 0;
		this.cursors.clear();
		this._heartbeats.clear();
		this._unavailableShardIds.clear();
		this.context = null;
	}

	/**
	 * Publishes one relay frame while atomically checking shard ownership.
	 *
	 * @param data The owned Redis connection, frame, shard, and lease token.
	 * @returns A stream cursor when the frame was appended to a retained log.
	 */
	public abstract publish(data: RelayPublication): Promise<string | undefined>;

	/**
	 * Whether workers restore from checkpoints the relay captures, which needs the relay to keep
	 * a mirror of every shard's state. Transports that save their own checkpoints return false.
	 */
	public get shouldRelayKeepState(): boolean {
		return true;
	}

	/**
	 * Additional transport-specific delivery setup after state restoration.
	 *
	 * @param _checkpoints Initial boundaries supplied by the relay.
	 */
	protected async startDelivery(_checkpoints: GatewayCheckpoint[]): Promise<void> {
		// Pub/Sub delivery is already active once the subscription opens.
	}

	/**
	 * Restores every assigned shard and starts delivery. The default asks the relay for a
	 * checkpoint of each shard.
	 *
	 * @param generation The generation performing synchronization.
	 * @param shardIds The shards to restore.
	 */
	protected async synchronize(generation: number, shardIds: number[]): Promise<void> {
		const checkpoints = await this._requestCheckpoints(generation, shardIds);
		await this.getContext().configure({ shardIds, shardCount: checkpoints[0].shardCount });

		for (const checkpoint of checkpoints) this.restore(checkpoint);

		await this.startDelivery(checkpoints);
	}

	/**
	 * Releases transport-specific readers on reconnect or shutdown.
	 */
	protected abstract stopDelivery(): void;

	/**
	 * Publishes a frame on the shard's live Pub/Sub channel.
	 *
	 * @param data The frame and the lease that fences it.
	 */
	protected async publishLive(data: RelayPublication): Promise<void> {
		const lease = { key: this.key(data.shardId, "owner"), owner: data.owner };
		const message = encodePublication(
			data,
			this.options.maxPayloadBytes,
			"Gateway frame exceeds maxPayloadBytes."
		);

		await publishIfOwner(data.redis, lease, this.key(data.shardId, "events"), message);
	}

	/**
	 * Enforces continuity before synchronously applying one packet.
	 *
	 * @param envelope The validated dispatch.
	 * @param replay Whether application events must be suppressed during startup.
	 * @throws Error If the session changed or a dispatch is missing.
	 */
	protected accept(envelope: GatewayEnvelope, replay = false): void {
		const cursor = this.cursors.get(envelope.shardId);
		if (!cursor) throw new Error("A dispatch arrived for an unassigned shard.");

		if (cursor.epoch !== envelope.epoch) {
			this.context?.event({
				type: GatewayEvents.GatewayGap,
				shardId: envelope.shardId,
				reason: "Discord gateway session changed; restoring a fresh checkpoint."
			});
			throw new GatewayContinuityError("Discord gateway session changed.");
		}

		if (envelope.sequence <= cursor.sequence) return;

		// A dispatch that follows left-out ones names the one published before it, which must
		// be the one applied last: anything else was lost, not left out.
		if ((envelope.previous ?? envelope.sequence - 1) !== cursor.sequence) {
			this.context?.event({
				type: GatewayEvents.GatewayGap,
				shardId: envelope.shardId,
				reason: `Expected ${cursor.sequence + 1}, received ${envelope.sequence}.`
			});
			throw new GatewayContinuityError("Redis gateway dispatch sequence gap.");
		}

		this.getContext().dispatch({
			packet: envelope.packet,
			shardId: envelope.shardId,
			replay
		});
		cursor.sequence = envelope.sequence;
	}

	/**
	 * Restores a checkpoint. Streams can retain an in-memory cursor during reconnects.
	 *
	 * @param checkpoint The relay's current cache boundary.
	 */
	protected restore(checkpoint: GatewayCheckpoint): void {
		this.getContext().restore(checkpoint);
		this.cursors.set(checkpoint.shardId, {
			epoch: checkpoint.epoch,
			sequence: checkpoint.sequence
		});
	}

	/**
	 * Checks Pub/Sub continuity. Streams override this because their reader may lag safely.
	 *
	 * @param frame The relay's current watermark.
	 * @throws Error If the relay published dispatches this worker did not apply.
	 */
	protected checkHeartbeat(frame: HeartbeatFrame): void {
		const cursor = this.cursors.get(frame.shardId);
		if (!this._synchronized || !cursor) return;

		const matchesCursor = cursor.epoch === frame.epoch && cursor.sequence === frame.sequence;
		if (!matchesCursor) {
			throw new Error("Relay watermark does not match the subscriber's state.");
		}
	}

	/**
	 * Sends one correlated control operation and bounds its response lifetime.
	 *
	 * @param data The target shard and operation.
	 * @throws Error If the relay rejects the request, is absent, or does not answer in time.
	 */
	protected async request(data: RedisRequestData): Promise<void> {
		const publisher = this.getPublisher();
		if (this._pending.size >= this.options.maxQueuedEvents) {
			throw new Error("Too many pending gateway requests.");
		}

		const id = randomUUID();
		const response = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(
				() => this._settle(id, new Error("Redis gateway request timed out.")),
				this.options.timeoutMs
			);

			this._pending.set(id, { resolve, reject, timer });
		});

		try {
			const message = JSON.stringify({ ...data, id, reply: this._reply });
			const receiverCount = await publisher.publish(
				this.key(data.shardId, "control"),
				message
			);

			if (receiverCount === 0) throw new Error("No gateway relay owns this shard.");
		} catch (error) {
			// The caller receives this failure directly, so the pending entry is discarded unsettled.
			this._discard(id);
			throw error;
		}

		return response;
	}

	/**
	 * Throws when a newer connection generation replaced the caller's work.
	 *
	 * @param generation The generation the caller started in.
	 */
	protected assertGeneration(generation: number): void {
		if (generation !== this.generation) throw new Error(SYNCHRONIZATION_INTERRUPTED_MESSAGE);
	}

	/**
	 * Opens an owned connection, discarding it if the generation changed while connecting.
	 *
	 * @param generation The generation that will own the connection.
	 * @returns A connected ioredis duplicate.
	 */
	protected async connectForGeneration(generation: number): Promise<Redis> {
		const redis = await this.duplicate();

		if (generation !== this.generation) {
			redis.disconnect();
			throw new Error(SYNCHRONIZATION_INTERRUPTED_MESSAGE);
		}

		return redis;
	}

	/**
	 * Invalidates in-flight work and reconnects without silently using stale caches.
	 *
	 * @param error The transport, continuity, or relay failure.
	 */
	protected recover(error: unknown): void {
		if (this._stopped || this._retry) return;

		this.generation++;
		this._synchronized = false;

		this.context?.event({ type: GatewayEvents.GatewayError, shardId: null, error });
		this.context?.event({
			type: GatewayEvents.GatewayDisconnect,
			shardId: null,
			reason: "Redis gateway requires synchronization."
		});

		this._close();
		this._retry = setTimeout(() => {
			this._retry = null;
			void this._connect().catch(connectError => this.recover(connectError));
		}, this.options.retryDelayMs);
	}

	/**
	 * Subscribes, restores each shard, then releases buffered live dispatches.
	 */
	private async _connect(): Promise<void> {
		const context = this.getContext();
		const generation = ++this.generation;
		const shardIds = this._resolveShardIds();

		this._shardIds = new Set(shardIds);
		this._synchronized = false;
		this._buffer.length = 0;
		this._bufferBytes = 0;
		this._unavailableShardIds.clear();
		this._reply = `${this.options.namespace}:reply:${randomUUID()}`;

		try {
			await this._openConnections(generation, shardIds);

			context.event({ type: GatewayEvents.GatewayConnect, shardId: null });
			this.assertGeneration(generation);

			await this.synchronize(generation, shardIds);
			this.assertGeneration(generation);

			for (const shardId of shardIds) this._heartbeats.set(shardId, Date.now());

			this._releaseBuffer();
			this._synchronized = true;

			// A shard whose relay started resynchronizing meanwhile completes when the relay does.
			for (const shardId of shardIds) {
				if (this._unavailableShardIds.has(shardId)) continue;

				context.event({ type: GatewayEvents.GatewaySyncComplete, shardId });
			}

			this._startHealthCheck(shardIds);
		} catch (error) {
			if (generation === this.generation) this._close();
			throw error;
		}
	}

	/**
	 * Resolves and validates the shards consumed by this worker.
	 *
	 * @returns The configured shard IDs.
	 */
	private _resolveShardIds(): number[] {
		const shardIds = this.options.shardIds ?? this.context?.shardIds ?? [];

		const hasUniqueShardIds =
			shardIds.length > 0 && new Set(shardIds).size === shardIds.length;
		const hasNonNegativeShardIds = shardIds.every(
			shardId => Number.isSafeInteger(shardId) && shardId >= 0
		);

		if (!hasUniqueShardIds || !hasNonNegativeShardIds) {
			throw new Error("Redis gateways require unique, non-negative shardIds.");
		}

		return shardIds;
	}

	/**
	 * Opens the publisher and subscriber, and subscribes to replies and live shard frames.
	 *
	 * @param generation The generation that owns the connections.
	 * @param shardIds The shards whose live frames are consumed.
	 */
	private async _openConnections(generation: number, shardIds: number[]): Promise<void> {
		const publisher = await this.connectForGeneration(generation);
		this.publisher = publisher;

		const subscriber = await this.connectForGeneration(generation);
		this.subscriber = subscriber;

		subscriber.on("message", (channel, raw) => this._handleMessage(generation, channel, raw));

		for (const connection of [publisher, subscriber]) {
			connection.once("end", () => {
				if (generation !== this.generation) return;

				this.recover(new Error("Redis gateway connection closed."));
			});
		}

		const eventChannels = shardIds.map(shardId => this.key(shardId, "events"));
		await subscriber.subscribe(this._reply, ...eventChannels);
	}

	/**
	 * Requests and validates one checkpoint per shard.
	 *
	 * @param generation The generation performing synchronization.
	 * @param shardIds The shards to restore.
	 * @returns One checkpoint per shard, all reporting the same shard count.
	 */
	private async _requestCheckpoints(
		generation: number,
		shardIds: number[]
	): Promise<GatewayCheckpoint[]> {
		const context = this.getContext();
		const checkpoints: GatewayCheckpoint[] = [];

		for (const shardId of shardIds) {
			context.event({ type: GatewayEvents.GatewaySyncStart, shardId });
			this.assertGeneration(generation);

			const checkpoint = await this._requestCheckpoint(shardId);
			this.assertGeneration(generation);

			const firstCheckpoint = checkpoints[0];
			if (firstCheckpoint && firstCheckpoint.shardCount !== checkpoint.shardCount) {
				throw new Error("Redis shard counts disagree.");
			}

			checkpoints.push(checkpoint);
		}

		return checkpoints;
	}

	/**
	 * Asks the relay to store a checkpoint, then reads it outside Pub/Sub.
	 *
	 * The relay keeps one checkpoint key per shard. A newer checkpoint written for another worker
	 * is equally valid, because this worker subscribed before requesting it.
	 *
	 * @param shardId The shard to restore.
	 * @returns The validated checkpoint.
	 */
	private async _requestCheckpoint(shardId: number): Promise<GatewayCheckpoint> {
		await this.request({ op: "checkpoint", shardId });

		const raw = await this.getPublisher().get(this.key(shardId, "checkpoint"));
		if (raw === null) throw new Error("The gateway checkpoint expired before it was read.");

		if (Buffer.byteLength(raw) > this.options.maxCheckpointBytes) {
			throw new RangeError("Gateway checkpoint exceeds maxCheckpointBytes.");
		}

		const checkpoint: unknown = JSON.parse(raw);
		if (!isCheckpoint(checkpoint, shardId)) {
			throw new Error("Invalid Redis gateway checkpoint.");
		}

		return checkpoint;
	}

	/**
	 * Applies dispatches buffered during synchronization without application events.
	 */
	private _releaseBuffer(): void {
		const buffered = this._buffer.splice(0);
		this._bufferBytes = 0;

		for (const envelope of buffered) this.accept(envelope, true);
	}

	/**
	 * Starts watching for relay heartbeats that stop arriving.
	 *
	 * @param shardIds The shards whose relay must stay alive.
	 */
	private _startHealthCheck(shardIds: number[]): void {
		const interval = Math.min(MAX_HEALTH_CHECK_INTERVAL_MS, this.options.healthTimeoutMs);

		this._health = setInterval(() => {
			const now = Date.now();
			const expiredShardId = shardIds.find(shardId => {
				const lastHeartbeat = this._heartbeats.get(shardId) ?? 0;
				return now - lastHeartbeat > this.options.healthTimeoutMs;
			});

			if (expiredShardId === undefined) return;

			this.recover(
				new Error(`Gateway relay heartbeat expired for shard ${expiredShardId}.`)
			);
		}, interval);
		this._health.unref();
	}

	/**
	 * Routes one subscriber message to the response or frame handler.
	 *
	 * @param generation The generation that owns the subscription.
	 * @param channel The channel the message arrived on.
	 * @param raw The serialized message.
	 */
	private _handleMessage(generation: number, channel: string, raw: string): void {
		if (generation !== this.generation) return;

		try {
			if (exceedsByteLength(raw, this.options.maxPayloadBytes)) {
				throw new RangeError("Redis gateway payload exceeds maxPayloadBytes.");
			}

			const data: unknown = JSON.parse(raw);

			if (channel === this._reply) this._handleResponse(data);
			else this._receive(data, raw);
		} catch (error) {
			this.recover(error);
		}
	}

	/**
	 * Receives one live frame after subscription, validating it before cache updates.
	 *
	 * @param value Parsed Redis frame data.
	 * @param raw The serialized frame.
	 * @throws Error If the frame is malformed or breaks continuity.
	 */
	private _receive(value: unknown, raw: string): void {
		if (isDispatchFrame(value)) {
			this._receiveDispatch(value, raw);
		} else if (isHeartbeatFrame(value)) {
			this._receiveHeartbeat(value);
		} else if (isLifecycleFrame(value)) {
			this._receiveLifecycle(value);
		} else {
			throw new Error("Invalid Redis gateway frame.");
		}
	}

	/**
	 * Applies a live dispatch, or buffers it until synchronization completes.
	 *
	 * @param frame The validated dispatch.
	 * @param raw The serialized frame.
	 * @throws Error If the synchronization buffer overflows.
	 */
	private _receiveDispatch(frame: DispatchFrame, raw: string): void {
		if (!this._shardIds.has(frame.shardId)) return;

		if (this._synchronized) {
			this.accept(frame);
			return;
		}

		// Only buffered frames need their exact size, for the buffer's byte limit.
		const byteLength = Buffer.byteLength(raw);

		const exceedsBuffer =
			this._buffer.length >= this.options.maxQueuedEvents ||
			this._bufferBytes + byteLength > this.options.maxQueuedBytes;
		if (exceedsBuffer) throw new Error("Redis synchronization buffer overflowed.");

		this._buffer.push(frame);
		this._bufferBytes += byteLength;
	}

	/**
	 * Records relay liveness and the upstream heartbeat latency.
	 *
	 * @param frame The validated heartbeat.
	 */
	private _receiveHeartbeat(frame: HeartbeatFrame): void {
		if (!this.cursors.has(frame.shardId)) return;

		this._heartbeats.set(frame.shardId, Date.now());
		this.context?.heartbeat({ shardId: frame.shardId, latency: frame.latency });
		this.checkHeartbeat(frame);
	}

	/**
	 * Mirrors relay shard availability without discarding state that remains continuous.
	 *
	 * A Discord resume keeps the session epoch and sequence, so the subscription stays open while
	 * the relay reconnects. Continuity checks on later dispatches decide whether a fresh
	 * checkpoint is needed.
	 *
	 * @param frame The validated lifecycle notification.
	 */
	private _receiveLifecycle(frame: LifecycleFrame): void {
		const { event } = frame;
		if (event.shardId === null || !this._shardIds.has(event.shardId)) return;

		const isUnavailable =
			event.type === GatewayEvents.GatewayDisconnect ||
			event.type === GatewayEvents.GatewaySyncStart;

		if (isUnavailable) this._unavailableShardIds.add(event.shardId);
		else if (event.type === GatewayEvents.GatewaySyncComplete) {
			this._unavailableShardIds.delete(event.shardId);
		}

		// Startup reports its own synchronization once every checkpoint is restored.
		if (this._synchronized && event.type !== GatewayEvents.GatewayConnect) {
			this.context?.event(event);
		}
	}

	/**
	 * Settles a pending request from the relay's response.
	 *
	 * @param value Parsed reply channel data.
	 */
	private _handleResponse(value: unknown): void {
		if (!isResponse(value)) return;

		const error = value.error === undefined ? undefined : new Error(value.error);
		this._settle(value.id, error);
	}

	/**
	 * Resolves or rejects one pending request and clears its timer.
	 *
	 * @param id The request correlation ID.
	 * @param error The failure, or undefined for success.
	 */
	private _settle(id: string, error?: Error): void {
		const pending = this._pending.get(id);
		if (!pending) return;

		this._discard(id);

		if (error) pending.reject(error);
		else pending.resolve();
	}

	/**
	 * Removes a pending request without settling it.
	 *
	 * @param id The request correlation ID.
	 */
	private _discard(id: string): void {
		const pending = this._pending.get(id);
		if (!pending) return;

		clearTimeout(pending.timer);
		this._pending.delete(id);
	}

	/**
	 * Stops owned connections and rejects outstanding work.
	 */
	private _close(): void {
		if (this._health) clearInterval(this._health);
		this._health = null;

		this.stopDelivery();
		this.publisher?.disconnect();
		this.subscriber?.disconnect();
		this.publisher = null;
		this.subscriber = null;

		// Deleting the current entry while iterating a Map is safe.
		for (const id of this._pending.keys()) {
			this._settle(id, new Error("Redis gateway connection stopped."));
		}
	}

	/**
	 * Returns the owner's callbacks.
	 *
	 * @throws Error If the gateway has no owner.
	 */
	protected getContext(): GatewayContext {
		if (!this.context) throw new Error("The Redis gateway has no owner.");
		return this.context;
	}

	/**
	 * Returns the owned publisher connection.
	 *
	 * @throws Error If the gateway is disconnected.
	 */
	protected getPublisher(): Redis {
		if (!this.publisher) throw new Error("The Redis gateway is not connected.");
		return this.publisher;
	}
}

/**
 * A worker's state can no longer follow the relay's dispatches, so it must be rebuilt.
 */
export class GatewayContinuityError extends Error {
	public override readonly name = "GatewayContinuityError";
}
