import { setTimeout as delay } from "node:timers/promises";
import type { Redis } from "ioredis";

import { GatewayEvents, type GatewayCheckpoint } from "../gateway/Types.js";
import { appendIfOwner } from "./Leases.js";
import {
	isCheckpoint,
	isDispatchFrame,
	isSession,
	type DispatchFrame,
	type GatewaySession,
	type HeartbeatFrame,
	encodeBounded,
	encodePublication,
	exceedsByteLength,
	previousStreamId
} from "./Protocol.js";
import {
	GatewayContinuityError,
	RedisGateway,
	type RedisGatewayOptions,
	type RelayPublication
} from "./RedisGateway.js";

const DEFAULT_MAX_LENGTH = 100_000;

const DEFAULT_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1_000;

/**
 * How long a saved checkpoint is kept, in milliseconds. One older than the stream's retention
 * can't be caught up anyway, so this only stops abandoned checkpoints from lingering.
 */
const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * How long a worker waits for the relay to start a session it requested, in milliseconds.
 * Discord can queue an identify for several seconds when many shards start together.
 */
const NEW_SESSION_TIMEOUT_MS = 60_000;

/**
 * How often a waiting worker checks for the requested session, in milliseconds.
 */
const NEW_SESSION_POLL_MS = 500;

/**
 * Maximum entries returned by one XREAD call.
 */
const STREAM_READ_COUNT = 100;

/**
 * How long a tailing XREAD waits for new entries, in milliseconds.
 */
const STREAM_BLOCK_MS = 1_000;

/**
 * Bounded retained dispatch delivery in addition to the shared Redis controls.
 */
export interface RedisStreamOptions extends RedisGatewayOptions {
	/**
	 * Approximate maximum retained entries per shard. It must hold more dispatches than a shard
	 * receives in `checkpointIntervalMs`, or a crashed worker rebuilds from a new session.
	 *
	 * @default 100_000
	 */
	maxLength?: number;

	/**
	 * How often each shard's state is saved, in milliseconds. A shard that received no
	 * dispatches since its last save is skipped. Every shard is also saved on `destroy`.
	 *
	 * @default 300_000
	 */
	checkpointIntervalMs?: number;
}

/**
 * A stream entry ID and its flat field/value list.
 */
type StreamEntry = [id: string, fields: string[]];

/**
 * A relay sequence watermark reported over Pub/Sub.
 */
interface Watermark {
	epoch: string;
	sequence: number;
}

/**
 * Delivers dispatches through one retained Redis stream per shard.
 *
 * Workers keep the only copy of the state. Each one saves its shards' state with the stream
 * entry it covers, and on start restores that checkpoint and replays the stream from there.
 * Without a usable checkpoint, a worker rebuilds the shard from its session's READY dispatch, and
 * when the stream no longer holds that either, it asks the relay for a new Discord session.
 * Lifecycle notifications and heartbeat watermarks still use the live Pub/Sub channel.
 */
export class RedisStream extends RedisGateway {
	/**
	 * The configured per-shard stream retention bound.
	 */
	private readonly _maxLength: number;

	/**
	 * How often each shard's state is saved, in milliseconds.
	 */
	private readonly _checkpointIntervalMs: number;

	/**
	 * Independent stream readers avoid shared-group work splitting and cross-slot reads.
	 */
	private readonly _readers = new Map<number, Redis>();

	/**
	 * The last applied stream entry ID, retained across transient broker disconnects.
	 */
	private readonly _ids = new Map<number, string>();

	/**
	 * Relay sequence watermarks used to detect a stream trimmed past a stalled reader.
	 */
	private readonly _watermarks = new Map<number, Watermark>();

	/**
	 * Shards restored by this connection, whose state may be saved.
	 */
	private readonly _restoredShardIds = new Set<number>();

	/**
	 * The boundary each shard was last saved at, so unchanged shards aren't saved again.
	 */
	private readonly _savedBoundaries = new Map<number, string>();

	/**
	 * The application's shard count reported by the relay.
	 */
	private _shardCount = 0;

	/**
	 * Periodic checkpoint task.
	 */
	private _checkpointTimer: ReturnType<typeof setInterval> | null = null;

	/**
	 * The checkpoint pass in progress, so passes never overlap.
	 */
	private _saving: Promise<void> = Promise.resolve();

	/**
	 * Configures stream retention, checkpoints, and common gateway limits.
	 *
	 * @param options The Redis connection, routing, retention, and checkpoint settings.
	 * @throws RangeError If `maxLength` or `checkpointIntervalMs` is not a positive safe integer.
	 */
	public constructor(options: RedisStreamOptions) {
		super(options);

		this._maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
		if (!Number.isSafeInteger(this._maxLength) || this._maxLength <= 0) {
			throw new RangeError("maxLength must be a positive safe integer.");
		}

		this._checkpointIntervalMs =
			options.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
		if (
			!Number.isSafeInteger(this._checkpointIntervalMs) ||
			this._checkpointIntervalMs <= 0
		) {
			throw new RangeError("checkpointIntervalMs must be a positive safe integer.");
		}
	}

	/**
	 * Stream workers save their own checkpoints, so the relay keeps no state for them.
	 */
	public override get shouldRelayKeepState(): boolean {
		return false;
	}

	/**
	 * Appends dispatches to the shard stream; other frames use the live channel.
	 *
	 * @param data The frame and its publisher's lease token.
	 * @returns The appended stream entry ID, when this is a dispatch.
	 */
	public async publish(data: RelayPublication): Promise<string | undefined> {
		if (data.frame.kind !== "dispatch") {
			await this.publishLive(data);
			return undefined;
		}

		const lease = { key: this.key(data.shardId, "owner"), owner: data.owner };
		const message = encodePublication(
			data,
			this.options.maxPayloadBytes,
			"Gateway frame exceeds maxPayloadBytes."
		);

		return appendIfOwner(data.redis, lease, {
			stream: this.key(data.shardId, "stream"),
			maxLength: this._maxLength,
			message
		});
	}

	/**
	 * Saves every restored shard whose state changed since its last save. Failures are reported
	 * as debug messages; the previous checkpoint stays in place.
	 */
	public saveCheckpoints(): Promise<void> {
		this._saving = this._saving.then(() => this._saveCheckpoints());
		return this._saving;
	}

	/**
	 * Saves each shard's state, then stops automatic recovery and forgets every warm cursor.
	 */
	public async destroy(): Promise<void> {
		await this.saveCheckpoints();
		await super.destroy();

		this._ids.clear();
		this._watermarks.clear();
		this._savedBoundaries.clear();
	}

	/**
	 * Restores each shard from this worker's checkpoint or the relay's session, catches up with
	 * the stream, then tails each shard independently.
	 *
	 * @param generation The generation performing synchronization.
	 * @param shardIds The shards to restore.
	 */
	protected override async synchronize(generation: number, shardIds: number[]): Promise<void> {
		const context = this.getContext();
		const sessions: GatewaySession[] = [];

		for (const shardId of shardIds) {
			context.event({ type: GatewayEvents.GatewaySyncStart, shardId });
			this.assertGeneration(generation);

			const session = await this._readSession(shardId);
			this.assertGeneration(generation);

			if (sessions[0] && sessions[0].shardCount !== session.shardCount) {
				throw new Error("Redis shard counts disagree.");
			}

			sessions.push(session);
		}

		this._shardCount = sessions[0].shardCount;
		await context.configure({ shardIds, shardCount: this._shardCount });
		this.assertGeneration(generation);

		for (const session of sessions) {
			const redis = await this.connectForGeneration(generation);
			this._readers.set(session.shardId, redis);

			await this._restoreShard({ redis, session, generation });
			this._restoredShardIds.add(session.shardId);
		}

		for (const [shardId, redis] of this._readers) {
			void this._tail({ redis, shardId, generation });
		}

		this._checkpointTimer = setInterval(() => {
			void this.saveCheckpoints();
		}, this._checkpointIntervalMs);
		this._checkpointTimer.unref();
	}

	/**
	 * Records watermarks without treating normal stream-reader lag as packet loss.
	 *
	 * @param frame The relay's latest sequence and liveness notification.
	 */
	protected checkHeartbeat(frame: HeartbeatFrame): void {
		this._watermarks.set(frame.shardId, { epoch: frame.epoch, sequence: frame.sequence });
	}

	/**
	 * Stops blocking reads and checkpoints while preserving warm cursors for the next connection.
	 */
	protected stopDelivery(): void {
		if (this._checkpointTimer) clearInterval(this._checkpointTimer);
		this._checkpointTimer = null;

		for (const redis of this._readers.values()) redis.disconnect();
		this._readers.clear();
		this._restoredShardIds.clear();
	}

	/**
	 * Brings one shard up to the stream's newest entry, choosing the cheapest valid source.
	 *
	 * Warm state from an earlier connection delivers what it missed as events. A restored
	 * checkpoint or a rebuilt session replays silently, as their dispatches were already handled
	 * by an earlier worker or happened while none was running.
	 *
	 * @param data The shard reader, the relay's current session, and the connection generation.
	 * @throws Error If the shard can't be restored yet; recovery retries it.
	 */
	private async _restoreShard(data: {
		redis: Redis;
		session: GatewaySession;
		generation: number;
	}): Promise<void> {
		const { redis, session, generation } = data;
		const shardId = session.shardId;

		const latest = await this._readLatest(redis, shardId);
		this.assertGeneration(generation);

		if (latest?.epoch !== session.epoch) {
			throw new Error(`The gateway relay is starting a new session for shard ${shardId}.`);
		}

		const target = latest.sequence;
		const catchUp = (replay: boolean): Promise<void> =>
			this._catchUp({ redis, shardId, target, generation, replay });

		const hasWarmCursor =
			this.cursors.get(shardId)?.epoch === session.epoch && this._ids.has(shardId);
		if (hasWarmCursor) return catchUp(false);

		this._forgetCursor(shardId);

		const checkpoint = await this._loadCheckpoint(shardId);
		this.assertGeneration(generation);

		if (checkpoint?.epoch === session.epoch && checkpoint.sequence <= target) {
			this.restore(checkpoint);
			this._ids.set(shardId, checkpoint.streamId);
			this._watermarks.delete(shardId);
			this._savedBoundaries.set(shardId, `${checkpoint.epoch}:${checkpoint.sequence}`);

			try {
				return await catchUp(true);
			} catch (error) {
				if (!(error instanceof GatewayContinuityError)) throw error;

				this.getContext().debug(
					`Shard ${shardId}'s checkpoint is older than the retained stream. Rebuilding it from its session.`
				);
			}
		}

		try {
			return await this._replaySession({ redis, session, target, generation });
		} catch (error) {
			if (!(error instanceof GatewayContinuityError)) throw error;
		}

		// The stream no longer holds the session's READY. The relay ignores this request once
		// the session is replaced, so several workers asking at once cause one reconnect.
		this.getContext().debug(
			`The stream no longer holds shard ${shardId}'s session. Requesting a new Discord session.`
		);
		await this.request({ op: "reconnect", shardId, epoch: session.epoch }).catch(
			() => undefined
		);

		const next = await this._waitForNewSession({ shardId, epoch: session.epoch, generation });
		if (next.shardCount !== this._shardCount) throw new Error("Redis shard counts disagree.");

		const nextLatest = await this._readLatest(redis, shardId);
		this.assertGeneration(generation);

		if (nextLatest?.epoch !== next.epoch) {
			throw new Error(`The gateway relay is starting a new session for shard ${shardId}.`);
		}

		await this._replaySession({
			redis,
			session: next,
			target: nextLatest.sequence,
			generation
		});
	}

	/**
	 * Rebuilds a shard from its session's READY dispatch, silently, up to the target sequence.
	 *
	 * @param data The shard reader, session, target sequence, and connection generation.
	 * @throws GatewayContinuityError If the stream no longer holds the session's READY.
	 */
	private async _replaySession(data: {
		redis: Redis;
		session: GatewaySession;
		target: number;
		generation: number;
	}): Promise<void> {
		const { redis, session, target, generation } = data;

		this._startFromSession(session);
		await this._catchUp({
			redis,
			shardId: session.shardId,
			target,
			generation,
			replay: true
		});
	}

	/**
	 * Waits until the relay records a session newer than the one a worker couldn't rebuild.
	 *
	 * @param data The shard, the old session's epoch, and the connection generation.
	 * @returns The new session.
	 * @throws Error If no new session starts in time.
	 */
	private async _waitForNewSession(data: {
		shardId: number;
		epoch: string;
		generation: number;
	}): Promise<GatewaySession> {
		const deadline = Date.now() + NEW_SESSION_TIMEOUT_MS;

		while (Date.now() < deadline) {
			await delay(NEW_SESSION_POLL_MS);
			this.assertGeneration(data.generation);

			const session = await this._readSession(data.shardId).catch(() => null);
			this.assertGeneration(data.generation);

			if (session && session.epoch !== data.epoch) return session;
		}

		throw new Error(
			`The gateway relay did not start a new session for shard ${data.shardId}.`
		);
	}

	/**
	 * Clears a shard's state and positions its cursor just before the session's READY dispatch.
	 *
	 * @param session The relay's current session for the shard.
	 * @throws Error If the client cannot discard one shard's state.
	 */
	private _startFromSession(session: GatewaySession): void {
		const context = this.getContext();
		if (!context.evict) {
			throw new Error("This gateway owner cannot rebuild a shard from its session.");
		}

		context.evict({ shardId: session.shardId, shardCount: session.shardCount });

		this.cursors.set(session.shardId, {
			epoch: session.epoch,
			sequence: session.sequence - 1
		});
		this._ids.set(session.shardId, previousStreamId(session.streamId));
		this._watermarks.delete(session.shardId);
	}

	/**
	 * Applies retained dispatches until the cursor reaches the target sequence.
	 *
	 * @param data The shard reader, target, connection generation, and whether to suppress events.
	 * @throws GatewayContinuityError If retention no longer covers the cursor.
	 */
	private async _catchUp(data: {
		redis: Redis;
		shardId: number;
		target: number;
		generation: number;
		replay: boolean;
	}): Promise<void> {
		const { redis, shardId, target, generation, replay } = data;

		try {
			while (this._getCursorSequence(shardId) < target) {
				const count = await this._read({
					redis,
					shardId,
					block: false,
					generation,
					replay
				});
				this.assertGeneration(generation);

				if (count === 0) {
					throw new GatewayContinuityError(
						"The retained stream no longer covers this cursor."
					);
				}
			}
		} catch (error) {
			// An interrupted catch-up keeps its warm cursor; a continuity failure must not.
			if (generation === this.generation) this._forgetCursor(shardId);
			throw error;
		}
	}

	/**
	 * Continues ordered delivery until shutdown, disconnect, or a continuity failure.
	 *
	 * @param data The shard reader and its connection generation.
	 */
	private async _tail(data: {
		redis: Redis;
		shardId: number;
		generation: number;
	}): Promise<void> {
		const read = (block: boolean): Promise<number> =>
			this._read({ ...data, block, replay: false });

		try {
			while (data.generation === this.generation) {
				const count = await read(true);
				if (data.generation !== this.generation) return;
				if (count > 0 || !this._isBehindWatermark(data.shardId)) continue;

				/*
				 * Watermarks arrive on the subscriber connection, so one can be handled before an
				 * XREAD reply that had already timed out. Redis appends a dispatch before publishing
				 * its watermark, so a read issued now must see that dispatch unless it was trimmed.
				 */
				const recheckedCount = await read(false);
				if (data.generation !== this.generation) return;

				if (recheckedCount === 0 && this._isBehindWatermark(data.shardId)) {
					throw new GatewayContinuityError(
						"Stream retention no longer covers the reader's state."
					);
				}
			}
		} catch (error) {
			if (data.generation !== this.generation) return;

			this._forgetCursor(data.shardId);
			this.recover(error);
		}
	}

	/**
	 * Reads a bounded batch and advances the cursor only after Client applies each event.
	 *
	 * @param data The reader, shard, blocking mode, connection generation, and event suppression.
	 * @returns The number of stream entries applied.
	 * @throws Error If an entry is malformed or breaks continuity.
	 */
	private async _read(data: {
		redis: Redis;
		shardId: number;
		block: boolean;
		generation: number;
		replay: boolean;
	}): Promise<number> {
		const lastId = this._ids.get(data.shardId);
		if (lastId === undefined) throw new Error("The stream reader has no cursor.");

		const readOptions = data.block
			? ["COUNT", STREAM_READ_COUNT, "BLOCK", STREAM_BLOCK_MS]
			: ["COUNT", STREAM_READ_COUNT];
		const reply = await data.redis.call(
			"XREAD",
			...readOptions,
			"STREAMS",
			this.key(data.shardId, "stream"),
			lastId
		);
		if (data.generation !== this.generation) return 0;

		let count = 0;

		for (const [id, fields] of parseStreamEntries(reply)) {
			if (data.generation !== this.generation) return count;

			const envelope = this._parseEntry(fields, data.shardId);
			this.accept(envelope, data.replay);
			this._ids.set(data.shardId, id);
			count++;
		}

		return count;
	}

	/**
	 * Reads the shard's newest stream entry, the boundary a restoring worker catches up to.
	 *
	 * @param redis The shard reader.
	 * @param shardId The shard.
	 * @returns The newest dispatch's session and sequence, or null for an empty stream.
	 */
	private async _readLatest(
		redis: Redis,
		shardId: number
	): Promise<{ epoch: string; sequence: number } | null> {
		const reply = await redis.call(
			"XREVRANGE",
			this.key(shardId, "stream"),
			"+",
			"-",
			"COUNT",
			1
		);
		if (!Array.isArray(reply) || reply.length === 0) return null;

		const entry: unknown = reply[0];
		if (!isStreamEntry(entry)) throw new Error("Unexpected XREVRANGE entry.");

		const envelope = this._parseEntry(entry[1], shardId);
		return { epoch: envelope.epoch, sequence: envelope.sequence };
	}

	/**
	 * Reads where the relay's current session for a shard begins.
	 *
	 * @param shardId The shard.
	 * @returns The validated session record.
	 * @throws Error If the relay hasn't started a session, or the record is invalid.
	 */
	private async _readSession(shardId: number): Promise<GatewaySession> {
		const raw = await this.getPublisher().get(this.key(shardId, "session"));
		if (raw === null) {
			throw new Error(`The gateway relay has not started a session for shard ${shardId}.`);
		}

		const session: unknown = JSON.parse(raw);
		if (!isSession(session, shardId)) throw new Error("Invalid gateway session record.");

		return session;
	}

	/**
	 * Reads this shard's saved checkpoint.
	 *
	 * @param shardId The shard.
	 * @returns The checkpoint, or null when there is none or it can't be used.
	 */
	private async _loadCheckpoint(
		shardId: number
	): Promise<(GatewayCheckpoint & { streamId: string }) | null> {
		const raw = await this.getPublisher().get(this.key(shardId, "state"));
		if (raw === null) return null;

		const context = this.getContext();

		if (exceedsByteLength(raw, this.options.maxCheckpointBytes)) {
			context.debug(
				`Shard ${shardId}'s checkpoint exceeds maxCheckpointBytes. Ignoring it.`
			);
			return null;
		}

		let checkpoint: unknown;

		try {
			checkpoint = JSON.parse(raw);
		} catch {
			checkpoint = null;
		}

		const isUsable =
			isCheckpoint(checkpoint, shardId) &&
			typeof checkpoint.streamId === "string" &&
			checkpoint.shardCount === this._shardCount;

		if (!isUsable) {
			context.debug(`Shard ${shardId}'s checkpoint is invalid. Ignoring it.`);
			return null;
		}

		return checkpoint as GatewayCheckpoint & { streamId: string };
	}

	/**
	 * Saves each restored shard whose boundary moved since its last save.
	 */
	private async _saveCheckpoints(): Promise<void> {
		const context = this.context;
		const publisher = this.publisher;
		if (!context?.capture || !publisher) return;

		for (const shardId of this._restoredShardIds) {
			const cursor = this.cursors.get(shardId);
			const streamId = this._ids.get(shardId);
			if (!cursor || !streamId) continue;

			const boundary = `${cursor.epoch}:${cursor.sequence}`;
			if (this._savedBoundaries.get(shardId) === boundary) continue;

			try {
				// The state, cursor, and stream ID are read together, between two dispatches.
				const checkpoint: GatewayCheckpoint = {
					version: 1,
					shardId,
					shardCount: this._shardCount,
					epoch: cursor.epoch,
					sequence: cursor.sequence,
					streamId,
					state: context.capture({ shardId, shardCount: this._shardCount })
				};
				const value = encodeBounded(
					checkpoint,
					this.options.maxCheckpointBytes,
					"Gateway checkpoint exceeds maxCheckpointBytes."
				);

				await publisher.set(this.key(shardId, "state"), value, "PX", CHECKPOINT_TTL_MS);
				this._savedBoundaries.set(shardId, boundary);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				context.debug(`Could not save shard ${shardId}'s checkpoint: ${message}`);
			}
		}
	}

	/**
	 * Extracts and validates the dispatch stored in one stream entry.
	 *
	 * @param fields The entry's flat field/value list.
	 * @param shardId The shard whose stream is being read.
	 * @returns The validated dispatch.
	 */
	private _parseEntry(fields: string[], shardId: number): DispatchFrame {
		const dataIndex = fields.indexOf("data");
		const raw = dataIndex === -1 ? undefined : fields[dataIndex + 1];

		if (raw === undefined || exceedsByteLength(raw, this.options.maxPayloadBytes)) {
			throw new Error("Invalid or oversized stream entry.");
		}

		const envelope: unknown = JSON.parse(raw);
		if (!isDispatchFrame(envelope) || envelope.shardId !== shardId) {
			throw new Error("Invalid shard stream dispatch.");
		}

		return envelope;
	}

	/**
	 * Checks whether the relay reported dispatches this reader has not applied.
	 *
	 * @param shardId The shard being tailed.
	 */
	private _isBehindWatermark(shardId: number): boolean {
		const watermark = this._watermarks.get(shardId);
		const cursor = this.cursors.get(shardId);
		if (!watermark || !cursor) return false;

		return watermark.epoch !== cursor.epoch || watermark.sequence > cursor.sequence;
	}

	/**
	 * Returns the applied sequence for a restored shard.
	 *
	 * @param shardId The restored shard.
	 */
	private _getCursorSequence(shardId: number): number {
		const cursor = this.cursors.get(shardId);
		if (!cursor) throw new Error("The stream reader has no cursor.");

		return cursor.sequence;
	}

	/**
	 * Forces the next connection to restore a checkpoint or session for one shard.
	 *
	 * @param shardId The shard whose warm state can no longer be trusted.
	 */
	private _forgetCursor(shardId: number): void {
		this.cursors.delete(shardId);
		this._ids.delete(shardId);
	}
}

/**
 * Normalizes an XREAD reply into its entries.
 *
 * @param reply The untrusted XREAD reply.
 * @returns The entries in stream order, or none when the read timed out.
 * @throws Error If the reply has an unexpected shape.
 */
function parseStreamEntries(reply: unknown): StreamEntry[] {
	if (reply === null) return [];
	if (!Array.isArray(reply)) throw new Error("Unexpected XREAD reply.");

	// Some Redis-compatible services unwrap the single-stream response pair.
	const streams: unknown[] = typeof reply[0] === "string" ? [reply] : reply;
	const entries: StreamEntry[] = [];

	for (const stream of streams) {
		if (!Array.isArray(stream) || !Array.isArray(stream[1])) {
			throw new Error("Unexpected XREAD reply.");
		}

		for (const entry of stream[1]) {
			if (!isStreamEntry(entry)) throw new Error("Unexpected XREAD entry.");
			entries.push(entry);
		}
	}

	return entries;
}

function isStreamEntry(value: unknown): value is StreamEntry {
	return (
		Array.isArray(value) &&
		typeof value[0] === "string" &&
		Array.isArray(value[1]) &&
		value[1].every(field => typeof field === "string")
	);
}
