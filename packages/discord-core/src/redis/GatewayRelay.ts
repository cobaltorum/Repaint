import { randomUUID } from "node:crypto";
import {
	GatewayDispatchEvents,
	type GatewayDispatchPayload,
	type GatewayIntentBits,
	type GatewaySendPayload
} from "@discordjs/core";
import { REST } from "@discordjs/rest";
import type { Redis } from "ioredis";

import { AsyncEventEmitter } from "../AsyncEventEmitter.js";
import type { StateOptions } from "../caching/State.js";
import { Events } from "../Events.js";
import { resolveIntents, validateShardAssignment } from "../gateway/Options.js";
import { captureGatewayState } from "../gateway/State.js";
import {
	GatewayEvents,
	type Gateway,
	type GatewayCheckpoint,
	type GatewayContext,
	type GatewayDispatch,
	type GatewayLifecycle,
	type ShardAssignment
} from "../gateway/Types.js";
import { WebSocketManager } from "../gateway/WebSocketManager.js";
import {
	acquireLease,
	isLeaseHeld,
	publishIfOwner,
	refreshIfOwner,
	releaseLease,
	renewLease,
	storeIfOwner,
	type ShardLease
} from "./Leases.js";
import {
	encodeBounded,
	parseRequest,
	type GatewaySession,
	type RedisFrame,
	type RedisRequest,
	type RedisResponse
} from "./Protocol.js";
import type { RedisGateway } from "./RedisGateway.js";

import Client from "../Client.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_LEASE_TIMEOUT_MS = 15_000;

/**
 * How long a session record outlives its last update, in milliseconds. A relay rewrites it on
 * every new session, so this only bounds how long an abandoned record lingers.
 */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Mirror retention unless the relay overrides it: current entities, no message history.
 */
const DEFAULT_MIRROR_STATE: StateOptions = {
	users: { strategy: "Map" },
	members: { strategy: "Map" },
	presences: { strategy: "Map" },
	voiceStates: { strategy: "Map" },
	messages: { strategy: "None" }
};

const STARTUP_CANCELLED_MESSAGE = "Gateway relay startup was cancelled.";

const REQUEST_FAILED_MESSAGE =
	"The gateway relay could not complete this request. The shard may be synchronizing.";

const CHECKPOINT_TOO_LARGE_MESSAGE =
	"Gateway checkpoint exceeds maxCheckpointBytes. Increase the limit or reduce mirror retention.";

/**
 * Decides what of an upstream dispatch is published: the dispatch's own packet, as it is; another
 * packet with the same type and sequence in its place; or nothing, with null. It runs as the
 * dispatch arrives, so it must be quick, and it sees each dispatch of a session once, in order.
 * What it returns for READY and RESUMED is ignored, and both are published as they are.
 */
export type GatewayFilter = (dispatch: GatewayDispatch) => GatewayDispatchPayload | null;

/**
 * Gateway ownership and relay limits, independent of a bot framework or process manager.
 */
export interface GatewayRelayOptions {
	/**
	 * The Redis transport shared with consuming workers.
	 */
	transport: RedisGateway;

	/**
	 * The upstream gateway. Defaults to a direct WebSocketManager.
	 */
	gateway?: Gateway;

	/**
	 * Intents used by the upstream gateway unless it supplies its own options.
	 */
	intents?: GatewayIntentBits[];

	/**
	 * Leaves dispatches out of what is published, or cuts them down. Left-out dispatches cost no
	 * queue space and nothing in Redis, and a relay mirror never sees them either.
	 */
	filter?: GatewayFilter;

	/**
	 * Explicit shard ownership, when Discord discovery should not choose it.
	 */
	shardIds?: number[];

	/**
	 * The application's total Discord shard count.
	 */
	shardCount?: number;

	/**
	 * Mirror retention. Defaults retain current entities, but no message history. Only used when
	 * the transport's workers restore from relay checkpoints.
	 */
	state?: StateOptions;

	/**
	 * Relay heartbeat and ownership renewal interval, in milliseconds.
	 *
	 * @default 5_000
	 */
	heartbeatIntervalMs?: number;

	/**
	 * Publisher ownership lease duration, in milliseconds. Must be at least twice the heartbeat
	 * interval.
	 *
	 * @default 15_000
	 */
	leaseTimeoutMs?: number;
}

/**
 * Events emitted by a gateway relay.
 */
export type GatewayRelayEvents = {
	[Key in GatewayLifecycle["type"]]: [event: GatewayLifecycle];
} & {
	/**
	 * Diagnostic messages from the upstream gateway and failed control requests.
	 */
	DEBUG: [message: string];
};

/**
 * The checkpoint boundary most recently stored for a shard.
 */
interface StoredCheckpoint {
	epoch: string;
	sequence: number;
}

/**
 * Serialized work and current cache state belonging to one Discord shard.
 */
interface RelayShard {
	/**
	 * Cache-only Client mirror, created after a fresh READY dispatch when workers need relay
	 * checkpoints.
	 */
	client: Client | null;

	/**
	 * In-process input feeding the mirror's ordinary normalization pipeline.
	 */
	input: MirrorGateway | null;

	/**
	 * Current Discord session generation.
	 */
	epoch: string;

	/**
	 * The last successfully published Discord sequence.
	 */
	sequence: number;

	/**
	 * With a filter, the last sequence of the session received upstream, left out or not. Null
	 * before the session's READY.
	 */
	seen: number | null;

	/**
	 * With a filter, the last sequence of the session queued for publication.
	 */
	passed: number;

	/**
	 * Last retained stream entry, or 0-0 before any dispatch is published.
	 */
	streamId: string;

	/**
	 * Whether the upstream shard has completed its READY or RESUMED handshake.
	 */
	ready: boolean;

	/**
	 * The boundary of the checkpoint currently stored in Redis, reused until a dispatch moves it.
	 */
	checkpoint: StoredCheckpoint | null;

	/**
	 * Sequential publication and checkpoint operations for this shard.
	 */
	tail: Promise<void>;

	/**
	 * Number of queued operations, including an in-flight publication.
	 */
	queued: number;

	/**
	 * Serialized bytes retained by queued operations.
	 */
	bytes: number;

	/**
	 * Latest upstream Discord heartbeat latency, in milliseconds.
	 */
	latency: number;
}

/**
 * One operation in a shard's FIFO queue.
 */
interface QueuedOperation {
	/**
	 * The shard whose queue runs the operation.
	 */
	shardId: number;

	/**
	 * Serialized bytes retained until the operation finishes.
	 */
	bytes: number;

	/**
	 * The ordered work.
	 */
	run: () => Promise<unknown>;
}

/**
 * Owns Discord gateway connections and publishes their dispatches to Redis workers.
 *
 * Each shard has an expiring lease that fences every write and a FIFO queue that orders
 * publications with requests. Transports whose workers restore from relay checkpoints also get
 * a cache-only Client mirror per shard to capture them from; stream workers save their own, so the
 * relay keeps no state for them. A fatal failure destroys the relay; create a new instance to
 * restart it.
 */
export class GatewayRelay extends AsyncEventEmitter<GatewayRelayEvents> {
	/**
	 * Public relay configuration, excluding the Discord token.
	 */
	private readonly _options: GatewayRelayOptions;

	/**
	 * The Redis transport shared with workers.
	 */
	private readonly _transport: RedisGateway;

	/**
	 * Upstream gateway owned by this relay.
	 */
	private readonly _gateway: Gateway;

	/**
	 * Relay heartbeat and lease renewal interval, in milliseconds.
	 */
	private readonly _heartbeatIntervalMs: number;

	/**
	 * Publisher ownership lease duration, in milliseconds.
	 */
	private readonly _leaseTimeoutMs: number;

	/**
	 * Whether each shard keeps a mirror for relay checkpoints.
	 */
	private readonly _isMirrored: boolean;

	/**
	 * Unique owner token fencing this publisher from competing relay processes.
	 */
	private readonly _owner = randomUUID();

	/**
	 * REST authentication and upstream gateway discovery.
	 */
	private readonly _rest = new REST({ version: "10" });

	/**
	 * Shard mirrors, cursors, and ordered publication queues.
	 */
	private readonly _shards = new Map<number, RelayShard>();

	/**
	 * Redis connection used for publication, replies, and ownership checks.
	 */
	private _publisher: Redis | null = null;

	/**
	 * Redis subscription receiving checkpoint and outbound command requests.
	 */
	private _subscriber: Redis | null = null;

	/**
	 * Periodic liveness and lease renewal task.
	 */
	private _timer: ReturnType<typeof setInterval> | null = null;

	/**
	 * Prevents overlapping lease renewal passes.
	 */
	private _isRenewing = false;

	/**
	 * Whether the relay accepts and publishes work.
	 */
	private _running = false;

	/**
	 * Shutdown is terminal so stale work can never attach to a new upstream session.
	 */
	private _destroyed = false;

	/**
	 * Shares shutdown completion between explicit cleanup and fatal error handling.
	 */
	private _closing: Promise<void> | null = null;

	/**
	 * The shard count declared by the upstream gateway.
	 */
	private _shardCount = 0;

	/**
	 * Builds a standalone relay. No network connection opens before login.
	 *
	 * @param options Upstream gateway, Redis transport, and mirror retention.
	 * @throws RangeError If the lease is shorter than two heartbeat intervals.
	 */
	public constructor(options: GatewayRelayOptions) {
		super();

		const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
		const leaseTimeoutMs = options.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS;

		const hasValidInterval =
			Number.isSafeInteger(heartbeatIntervalMs) && heartbeatIntervalMs > 0;
		const hasValidLease =
			Number.isSafeInteger(leaseTimeoutMs) && leaseTimeoutMs >= heartbeatIntervalMs * 2;

		if (!hasValidInterval || !hasValidLease) {
			throw new RangeError(
				"leaseTimeoutMs must be at least twice the positive heartbeat interval."
			);
		}

		this._options = options;
		this._transport = options.transport;
		this._gateway = options.gateway ?? new WebSocketManager();
		this._heartbeatIntervalMs = heartbeatIntervalMs;
		this._leaseTimeoutMs = leaseTimeoutMs;
		this._isMirrored = options.transport.shouldRelayKeepState;
	}

	/**
	 * Acquires shard ownership before opening upstream Discord connections.
	 *
	 * @param token The Discord bot token, retained only by the upstream gateway.
	 * @throws Error If another relay owns an assigned shard, or Redis or Discord is unreachable.
	 */
	public async login(token: string): Promise<void> {
		if (this._running || this._destroyed) {
			throw new Error(
				"This GatewayRelay is running or has shut down. Create a new instance."
			);
		}

		this._running = true;
		this._rest.setToken(token);

		try {
			await this._openConnections();
			await this._gateway.connect({
				rest: this._rest,
				token,
				intents: resolveIntents(this._options.intents),
				shardIds: this._options.shardIds,
				shardCount: this._options.shardCount,
				configure: assignment => this._configure(assignment),
				dispatch: data => this._dispatch({ ...data, token }),
				restore: () => {
					throw new Error("A relay upstream must provide live gateway dispatches.");
				},
				event: event => this._event(event),
				heartbeat: ({ shardId, latency }) => this._recordHeartbeat(shardId, latency),
				debug: message => {
					this.emit(Events.Debug, message);
				}
			});

			this._assertRunning();
		} catch (error) {
			await this.destroy();
			throw error;
		}
	}

	/**
	 * Closes upstream sockets, releases owned leases, and destroys mirror caches.
	 */
	public destroy(): Promise<void> {
		this._closing ??= this._destroy();
		return this._closing;
	}

	/**
	 * Opens the owned publisher and request subscriber connections.
	 */
	private async _openConnections(): Promise<void> {
		const publisher = await this._connectWhileRunning();
		this._publisher = publisher;

		const subscriber = await this._connectWhileRunning();
		this._subscriber = subscriber;

		for (const connection of [publisher, subscriber]) {
			connection.once("end", () => {
				if (this._running)
					this._fail(new Error("Gateway relay lost Redis connectivity."));
			});
		}

		subscriber.on("message", (channel, raw) => this._handleRequest(channel, raw));
	}

	/**
	 * Opens an owned connection, discarding it if startup was cancelled meanwhile.
	 *
	 * @returns A connected ioredis duplicate.
	 */
	private async _connectWhileRunning(): Promise<Redis> {
		const redis = await this._transport.duplicate();

		if (!this._running) {
			redis.disconnect();
			throw new Error(STARTUP_CANCELLED_MESSAGE);
		}

		return redis;
	}

	/**
	 * Acquires one expiring, fenced publisher lease for every assigned shard.
	 *
	 * @param assignment The upstream gateway's resolved shard assignment.
	 * @throws Error If another relay owns an assigned shard.
	 */
	private async _configure(assignment: ShardAssignment): Promise<void> {
		validateShardAssignment(assignment);
		this._assertRunning();

		const publisher = this._getPublisher();
		this._shardCount = assignment.shardCount;

		for (const shardId of assignment.shardIds) {
			const isAcquired = await acquireLease(
				publisher,
				this._getLease(shardId),
				this._leaseTimeoutMs
			);
			if (!isAcquired) throw new Error(`Another gateway relay owns shard ${shardId}.`);

			// Registering the shard first lets shutdown release the lease just acquired.
			this._shards.set(shardId, createRelayShard());
			this._assertRunning();
		}

		const controlChannels = assignment.shardIds.map(shardId =>
			this._transport.key(shardId, "control")
		);
		await this._getSubscriber().subscribe(...controlChannels);

		this._startRenewal();
	}

	/**
	 * Starts periodic lease renewal and heartbeat publication.
	 */
	private _startRenewal(): void {
		this._timer = setInterval(() => {
			if (this._isRenewing || !this._running) return;

			this._isRenewing = true;
			void this._renew()
				.catch(error => this._fail(error))
				.finally(() => {
					this._isRenewing = false;
				});
		}, this._heartbeatIntervalMs);
		this._timer.unref();
	}

	/**
	 * Renews ownership independently of busy publication queues, then sends ordered watermarks.
	 *
	 * @throws Error If another relay took over a shard.
	 */
	private async _renew(): Promise<void> {
		const publisher = this._getPublisher();

		for (const [shardId, shard] of this._shards) {
			const isRenewed = await renewLease(
				publisher,
				this._getLease(shardId),
				this._leaseTimeoutMs
			);
			if (!isRenewed) throw new Error(`Gateway relay lost ownership of shard ${shardId}.`);

			// Heartbeats continue while Discord resumes, so workers can tell a resume from a dead relay.
			if (!shard.epoch) continue;

			this._enqueue({
				shardId,
				bytes: 0,
				run: () =>
					this._publish(shardId, {
						version: 1,
						kind: "heartbeat",
						shardId,
						epoch: shard.epoch,
						sequence: shard.sequence,
						latency: shard.latency
					})
			});
		}
	}

	/**
	 * Queues a live dispatch, applying mirror state only inside its publication boundary.
	 *
	 * @param data The upstream dispatch and the token for the shard's mirror client.
	 */
	private _dispatch(data: GatewayDispatch & { token: string }): void {
		const passed = this._filtered(data);
		if (!passed) return;

		// The clone detaches the mirror and the published frame from objects the upstream reuses.
		const raw = JSON.stringify(passed.packet);
		const packet = JSON.parse(raw) as GatewayDispatchPayload;

		this._enqueue({
			shardId: data.shardId,
			bytes: Buffer.byteLength(raw),
			run: () =>
				this._publishDispatch({
					packet,
					raw,
					shardId: data.shardId,
					token: data.token,
					previous: passed.previous
				})
		});
	}

	/**
	 * Puts a dispatch through the filter, in arrival order, and keeps count of what was left out.
	 * Anything out of order is passed on unfiltered, so that publication finds the gap.
	 *
	 * @param data The upstream dispatch.
	 * @returns What to publish, with the sequence published before it where dispatches were left
	 * out between them; or null for nothing.
	 */
	private _filtered(
		data: GatewayDispatch
	): { packet: GatewayDispatchPayload; previous?: number } | null {
		const { filter } = this._options;
		const { packet, shardId } = data;
		const shard = this._shards.get(shardId);
		if (!filter || !shard) return { packet };

		const isReady = packet.t === GatewayDispatchEvents.Ready;
		const seen = isReady ? packet.s - 1 : shard.seen;

		if (seen === null) return { packet };
		// Discord replays dispatches after a resume. Those seen before were judged then.
		if (packet.s <= seen) return null;
		if (packet.s !== seen + 1) return { packet };
		shard.seen = packet.s;

		let result: GatewayDispatchPayload | null;

		try {
			result = filter({ packet, shardId });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.emit(Events.Debug, `The dispatch filter failed: ${message}`);
			result = packet;
		}

		if (isReady || packet.t === GatewayDispatchEvents.Resumed) result = packet;
		if (!result) return null;

		const previous = isReady || shard.passed === packet.s - 1 ? undefined : shard.passed;
		shard.passed = packet.s;

		return { packet: result, previous };
	}

	/**
	 * Applies one dispatch to the shard mirror, when there is one, and publishes it to workers.
	 *
	 * @param data The cloned dispatch, its JSON, its shard, and the token for a new mirror.
	 * @throws Error If the upstream skipped a dispatch or resumed without READY.
	 */
	private async _publishDispatch(
		data: GatewayDispatch & { raw: string; token: string; previous?: number }
	): Promise<void> {
		const { packet, shardId } = data;
		const shard = this._getShard(shardId);

		const isReady = packet.t === GatewayDispatchEvents.Ready;
		if (isReady) {
			await this._startSession({ shard, shardId, token: data.token, sequence: packet.s });
			if (!this._running) return;
		}

		const mirrorContext = shard.input?.context;
		if (!shard.epoch || (this._isMirrored && !mirrorContext)) {
			throw new Error("A fresh relay must receive READY before any resumed dispatch.");
		}

		// Discord replays already-published dispatches after a resume.
		if (packet.s <= shard.sequence) return;

		const { previous } = data;
		if ((previous ?? packet.s - 1) !== shard.sequence) {
			throw new Error(`Upstream gateway sequence gap on shard ${shardId}.`);
		}

		const frame = {
			version: 1,
			kind: "dispatch",
			shardId,
			epoch: shard.epoch,
			sequence: packet.s,
			...(previous === undefined ? {} : { previous }),
			packet
		} as const;
		// The packet's JSON already exists, so build the frame around it instead of serializing
		// the packet again. Same keys, in the order JSON.stringify(frame) would write them.
		const before = previous === undefined ? "" : `"previous":${previous},`;
		const encoded = `{"version":1,"kind":"dispatch","shardId":${shardId},"epoch":${JSON.stringify(shard.epoch)},"sequence":${packet.s},${before}"packet":${data.raw}}`;

		mirrorContext?.dispatch({ packet, shardId, replay: true });

		const streamId = await this._publish(shardId, frame, encoded);

		shard.sequence = packet.s;
		if (!streamId) return;

		shard.streamId = streamId;
		if (isReady) await this._storeSession(shardId, shard, streamId);
	}

	/**
	 * Records where a new session begins in the shard's stream, so a worker without a usable
	 * checkpoint can rebuild the shard from its READY dispatch.
	 *
	 * @param shardId The shard.
	 * @param shard The shard's relay state.
	 * @param streamId The READY dispatch's stream entry.
	 */
	private async _storeSession(
		shardId: number,
		shard: RelayShard,
		streamId: string
	): Promise<void> {
		const session: GatewaySession = {
			version: 1,
			shardId,
			shardCount: this._shardCount,
			epoch: shard.epoch,
			sequence: shard.sequence,
			streamId
		};

		await storeIfOwner(this._getPublisher(), this._getLease(shardId), {
			key: this._transport.key(shardId, "session"),
			value: JSON.stringify(session),
			ttlMs: SESSION_TTL_MS
		});
	}

	/**
	 * Starts a new Discord session for a shard, replacing its mirror when it has one.
	 *
	 * @param data The shard, its token, and the READY dispatch's sequence.
	 */
	private async _startSession(data: {
		shard: RelayShard;
		shardId: number;
		token: string;
		sequence: number;
	}): Promise<void> {
		const { shard, shardId } = data;

		await shard.client?.destroy();
		if (!this._running) return;

		shard.epoch = randomUUID();
		shard.sequence = data.sequence - 1;
		shard.checkpoint = null;
		if (!this._isMirrored) return;

		shard.input = new MirrorGateway({ shardIds: [shardId], shardCount: this._shardCount });
		shard.client = new Client({
			mirror: true,
			gateway: shard.input,
			state: { ...DEFAULT_MIRROR_STATE, ...this._options.state }
		});

		await shard.client.login(data.token);
		if (!this._running) await shard.client.destroy();
	}

	/**
	 * Preserves upstream lifecycle ordering relative to published dispatches.
	 *
	 * @param event The original upstream transition.
	 */
	private _event(event: GatewayLifecycle): void {
		this.emit(event.type, event);

		const shardId = event.shardId;
		if (shardId === null || !this._shards.has(shardId)) return;

		this._enqueue({ shardId, bytes: 0, run: () => this._publishLifecycle(shardId, event) });
	}

	/**
	 * Updates shard readiness and publishes the transition to workers.
	 *
	 * @param shardId The shard that changed state.
	 * @param event The upstream transition.
	 */
	private async _publishLifecycle(shardId: number, event: GatewayLifecycle): Promise<void> {
		const shard = this._getShard(shardId);

		switch (event.type) {
			case GatewayEvents.GatewaySyncStart:
			case GatewayEvents.GatewayDisconnect:
				shard.ready = false;
				break;
			case GatewayEvents.GatewaySyncComplete:
				shard.ready = true;
				break;
			default:
				break;
		}

		// Errors are not serializable and may describe connection internals.
		await this._publish(shardId, {
			version: 1,
			kind: "lifecycle",
			event: { ...event, error: undefined }
		});
	}

	/**
	 * Publishes one frame through the transport with this relay's lease.
	 *
	 * @param shardId The shard that owns the frame.
	 * @param frame The frame to publish.
	 * @param encoded The frame already serialized, when available.
	 * @returns The stream entry ID, when the transport retains dispatches.
	 */
	private _publish(
		shardId: number,
		frame: RedisFrame,
		encoded?: string
	): Promise<string | undefined> {
		return this._transport.publish({
			redis: this._getPublisher(),
			shardId,
			owner: this._owner,
			frame,
			...(encoded === undefined ? {} : { encoded })
		});
	}

	/**
	 * Adds bounded work to exactly one shard's FIFO queue.
	 *
	 * @param operation The shard, retained byte cost, and ordered work.
	 */
	private _enqueue(operation: QueuedOperation): void {
		if (!this._running) return;

		const shard = this._shards.get(operation.shardId);
		if (!shard) {
			this._fail(new Error("Upstream emitted an unassigned shard."));
			return;
		}

		const limits = this._transport.options;
		const exceedsLimits =
			operation.bytes > limits.maxPayloadBytes ||
			shard.queued >= limits.maxQueuedEvents ||
			shard.bytes + operation.bytes > limits.maxQueuedBytes;

		if (exceedsLimits) {
			this._fail(new Error(`Gateway relay queue overflow on shard ${operation.shardId}.`));
			return;
		}

		shard.queued++;
		shard.bytes += operation.bytes;
		shard.tail = shard.tail
			.then(async () => {
				if (this._running) await operation.run();
			})
			.catch(error => this._fail(error))
			.finally(() => {
				shard.queued--;
				shard.bytes -= operation.bytes;
			});
	}

	/**
	 * Queues only bounded, namespaced requests for shards owned by this relay.
	 *
	 * @param channel The subscribed shard control channel.
	 * @param raw The serialized request.
	 */
	private _handleRequest(channel: string, raw: string): void {
		if (!this._running) return;

		const byteLength = Buffer.byteLength(raw);
		if (byteLength > this._transport.options.maxPayloadBytes) return;

		const request = parseRequest(raw, this._transport.options.namespace);
		if (!request || !this._shards.has(request.shardId)) return;
		if (channel !== this._transport.key(request.shardId, "control")) return;

		this._enqueue({
			shardId: request.shardId,
			bytes: byteLength,
			run: () => this._answerRequest(request)
		});
	}

	/**
	 * Performs one request and publishes its outcome on the worker's reply channel.
	 *
	 * @param request The validated request.
	 */
	private async _answerRequest(request: RedisRequest): Promise<void> {
		const response: RedisResponse = { id: request.id };

		try {
			await this._performRequest(request);
		} catch (error) {
			// Workers receive actionable size errors verbatim and a generic message otherwise.
			response.error =
				error instanceof RangeError ? error.message : REQUEST_FAILED_MESSAGE;
			this.emit(Events.Debug, `Gateway control request failed: ${getErrorMessage(error)}`);
		}

		await publishIfOwner(
			this._getPublisher(),
			this._getLease(request.shardId),
			request.reply,
			JSON.stringify(response)
		);
	}

	/**
	 * Runs the operation named by a request.
	 *
	 * @param request The validated request.
	 * @throws Error If the shard is synchronizing or the operation fails.
	 */
	private async _performRequest(request: RedisRequest): Promise<void> {
		const shard = this._getShard(request.shardId);

		// A shard already on a newer session, or still starting one, needs no reconnect.
		if (request.op === "reconnect") {
			if (shard.ready && shard.epoch === request.epoch) {
				await this._reconnectShard(request.shardId);
			}
			return;
		}

		if (!shard.ready || !shard.epoch) {
			throw new Error("The upstream shard is not synchronized.");
		}

		switch (request.op) {
			case "checkpoint":
				if (!shard.client) {
					throw new Error(
						"This relay keeps no mirror; its workers save their own checkpoints."
					);
				}

				await this._storeCheckpoint(request.shardId, shard, shard.client);
				break;
			case "send":
				await this._forwardCommand(request.shardId, request.payload);
				break;
		}
	}

	/**
	 * Replaces a shard's Discord session while this relay still owns it.
	 *
	 * @param shardId The shard to reconnect.
	 * @throws Error If ownership changed or the upstream cannot reconnect one shard.
	 */
	private async _reconnectShard(shardId: number): Promise<void> {
		const ownsShard = await isLeaseHeld(this._getPublisher(), this._getLease(shardId));
		if (!ownsShard || !this._running) throw new Error("Gateway shard ownership changed.");

		if (!this._gateway.reconnect) {
			throw new Error("The upstream gateway cannot reconnect one shard.");
		}

		this.emit(
			Events.Debug,
			`Starting a new session for shard ${shardId} at a worker's request.`
		);

		// Reconnecting waits for the new handshake, whose dispatches queue behind this request, so
		// it runs outside the queue. A shard that cannot reconnect leaves the relay unusable.
		void this._gateway.reconnect(shardId).catch(error => this._fail(error));
	}

	/**
	 * Stores the shard's checkpoint under its checkpoint key, reusing an unchanged one.
	 *
	 * Capturing and serializing a checkpoint blocks the relay's event loop, so workers that
	 * synchronize at the same boundary share one stored copy.
	 *
	 * @param shardId The shard to checkpoint.
	 * @param shard The shard's relay state.
	 * @param client The shard's mirror.
	 * @throws RangeError If the checkpoint exceeds `maxCheckpointBytes`.
	 */
	private async _storeCheckpoint(
		shardId: number,
		shard: RelayShard,
		client: Client
	): Promise<void> {
		const publisher = this._getPublisher();
		const lease = this._getLease(shardId);
		const key = this._transport.key(shardId, "checkpoint");
		const ttlMs = this._transport.options.timeoutMs;

		const isStoredBoundary =
			shard.checkpoint !== null &&
			shard.checkpoint.epoch === shard.epoch &&
			shard.checkpoint.sequence === shard.sequence;

		if (isStoredBoundary && (await refreshIfOwner(publisher, lease, { key, ttlMs }))) return;

		const checkpoint: GatewayCheckpoint = {
			version: 1,
			shardId,
			shardCount: this._shardCount,
			epoch: shard.epoch,
			sequence: shard.sequence,
			streamId: shard.streamId,
			state: captureGatewayState(client)
		};
		const value = encodeBounded(
			checkpoint,
			this._transport.options.maxCheckpointBytes,
			CHECKPOINT_TOO_LARGE_MESSAGE
		);

		await storeIfOwner(publisher, lease, { key, value, ttlMs });
		shard.checkpoint = { epoch: checkpoint.epoch, sequence: checkpoint.sequence };
	}

	/**
	 * Forwards a worker's gateway command while this relay still owns the shard.
	 *
	 * @param shardId The shard receiving the command.
	 * @param payload The validated application command.
	 * @throws Error If ownership changed.
	 */
	private async _forwardCommand(shardId: number, payload: GatewaySendPayload): Promise<void> {
		const ownsShard = await isLeaseHeld(this._getPublisher(), this._getLease(shardId));
		if (!ownsShard || !this._running) throw new Error("Gateway shard ownership changed.");

		await this._gateway.send(shardId, payload);
	}

	/**
	 * Records the latest upstream heartbeat latency for a shard.
	 *
	 * @param shardId The measured shard.
	 * @param latency The heartbeat round trip, in milliseconds.
	 */
	private _recordHeartbeat(shardId: number, latency: number): void {
		const shard = this._shards.get(shardId);
		if (shard) shard.latency = latency;
	}

	/**
	 * Stops upstream delivery on overflow, broker failure, or lost ownership.
	 *
	 * @param error The fatal relay failure.
	 */
	private _fail(error: unknown): void {
		if (!this._running) return;

		this.emit(GatewayEvents.GatewayError, {
			type: GatewayEvents.GatewayError,
			shardId: null,
			error
		});
		void this.destroy();
	}

	/**
	 * Performs terminal cleanup once, including shutdown after a failed login.
	 */
	private async _destroy(): Promise<void> {
		this._destroyed = true;
		this._running = false;

		if (this._timer) clearInterval(this._timer);
		this._timer = null;

		// Shutdown continues past individual failures so leases are still released.
		await this._gateway.destroy().catch(() => undefined);

		for (const [shardId, shard] of this._shards) {
			await shard.client?.destroy();

			if (this._publisher) {
				await releaseLease(this._publisher, this._getLease(shardId)).catch(
					() => undefined
				);
			}
		}

		this._subscriber?.disconnect();
		this._publisher?.disconnect();
		this._subscriber = null;
		this._publisher = null;
		this._shards.clear();
		this._rest.clearHandlerSweeper();
		this._rest.clearHashSweeper();
	}

	/**
	 * Throws when shutdown began while the caller was waiting.
	 */
	private _assertRunning(): void {
		if (!this._running) throw new Error(STARTUP_CANCELLED_MESSAGE);
	}

	/**
	 * Returns the relay's lease for one shard.
	 *
	 * @param shardId The leased shard.
	 */
	private _getLease(shardId: number): ShardLease {
		return { key: this._transport.key(shardId, "owner"), owner: this._owner };
	}

	/**
	 * Returns an assigned shard's state.
	 *
	 * @param shardId The assigned shard.
	 * @throws Error If the shard is not owned by this relay.
	 */
	private _getShard(shardId: number): RelayShard {
		const shard = this._shards.get(shardId);
		if (!shard) throw new Error(`Gateway relay does not own shard ${shardId}.`);

		return shard;
	}

	/**
	 * Returns the owned publisher connection.
	 *
	 * @throws Error If the relay is not connected.
	 */
	private _getPublisher(): Redis {
		if (!this._publisher) throw new Error("The gateway relay is not connected to Redis.");
		return this._publisher;
	}

	/**
	 * Returns the owned request subscriber connection.
	 *
	 * @throws Error If the relay is not connected.
	 */
	private _getSubscriber(): Redis {
		if (!this._subscriber) throw new Error("The gateway relay is not connected to Redis.");
		return this._subscriber;
	}
}

/**
 * In-process gateway feeding one relay shard's dispatches into a cache-only Client mirror.
 */
class MirrorGateway implements Gateway {
	/**
	 * The attached mirror's callbacks.
	 */
	public context: GatewayContext | null = null;

	/**
	 * The single relay shard this mirror represents.
	 */
	private readonly _assignment: ShardAssignment;

	/**
	 * Prepares a mirror input for one relay shard.
	 *
	 * @param assignment The mirrored shard and the application's shard count.
	 */
	public constructor(assignment: ShardAssignment) {
		this._assignment = assignment;
	}

	/**
	 * Attaches the cache-only Client mirror and declares its shard.
	 *
	 * @param context Native dispatch and state callbacks.
	 */
	public async connect(context: GatewayContext): Promise<void> {
		this.context = context;
		await context.configure(this._assignment);
	}

	/**
	 * Mirror gateways never send commands.
	 */
	public async send(): Promise<void> {
		throw new Error("A cache mirror cannot send gateway commands.");
	}

	/**
	 * Detaches the mirror without affecting the upstream gateway.
	 */
	public async destroy(): Promise<void> {
		this.context = null;
	}
}

/**
 * Creates the initial state for a newly leased shard.
 *
 * @returns Relay state awaiting the shard's first READY dispatch.
 */
function createRelayShard(): RelayShard {
	return {
		client: null,
		input: null,
		epoch: "",
		sequence: -1,
		seen: null,
		passed: 0,
		streamId: "0-0",
		ready: false,
		checkpoint: null,
		tail: Promise.resolve(),
		queued: 0,
		bytes: 0,
		latency: 0
	};
}

function getErrorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}
