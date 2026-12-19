import { Redis, type RedisOptions } from "ioredis";

import { parseInstance } from "../Protocol.js";
import type { InstanceRecord, Transport } from "../Transport.js";

/**
 * How long an idle registry hash is kept after its last heartbeat.
 */
const REGISTRY_IDLE_MS = 60_000;

/**
 * How a Redis transport connects. Pass `host`/`port` and any other ioredis option, a `url`, or an
 * existing `redis` connection.
 */
export type RedisTransportOptions = RedisOptions & {
	/**
	 * A Redis URL, such as `redis://localhost:6379`.
	 */
	url?: string;

	/**
	 * An existing connection to publish and run commands on. The transport never closes it, and
	 * subscribes on its own duplicate.
	 */
	redis?: Redis;

	/**
	 * Receives connection errors. Each is followed by a reconnect, which rejects waiting calls.
	 */
	onError?(error: Error): void;
};

/**
 * Carries calls over Redis Pub/Sub, with the instance registry in Redis hashes.
 */
export class RedisTransport implements Transport {
	/**
	 * Publishes and runs commands.
	 */
	private readonly _command: Redis;

	/**
	 * Holds the subscriptions. ioredis restores them after a reconnect.
	 */
	private readonly _subscriber: Redis;

	/**
	 * Whether this transport created the command connection and so closes it.
	 */
	private readonly _ownsCommand: boolean;

	/**
	 * Message listeners.
	 */
	private readonly _messageListeners = new Set<(channel: string, message: string) => void>();

	/**
	 * Lost-connection listeners.
	 */
	private readonly _disconnectListeners = new Set<() => void>();

	/**
	 * How many clients and services are using this transport.
	 */
	private _users = 0;

	/**
	 * The connection in progress, shared by concurrent connect() calls.
	 */
	private _connecting: Promise<void> | null = null;

	/**
	 * Whether the subscriber dropped since it was last ready, so each drop is reported once.
	 */
	private _isDown = false;

	/**
	 * @param options Connection options.
	 */
	public constructor(options: RedisTransportOptions = {}) {
		const { url, redis, onError, ...redisOptions } = options;
		const report = (error: Error) => onError?.(error);
		this._ownsCommand = !redis;
		this._command =
			redis ??
			(url
				? new Redis(url, { ...redisOptions, lazyConnect: true })
				: new Redis({ ...redisOptions, lazyConnect: true }));
		this._subscriber = this._command.duplicate({ lazyConnect: true, autoResubscribe: true });

		this._subscriber.on("message", (channel: string, message: string) => {
			for (const listener of this._messageListeners) listener(channel, message);
		});
		this._subscriber.on("ready", () => (this._isDown = false));
		for (const event of ["reconnecting", "end"])
			this._subscriber.on(event, () => {
				if (this._isDown || !this._users) return;
				this._isDown = true;
				for (const listener of this._disconnectListeners) listener();
			});
		// Errors are followed by a reconnect or an end event, which report the drop.
		this._subscriber.on("error", report);
		if (this._ownsCommand) this._command.on("error", report);
	}

	/**
	 * Connects on the first use; later calls share that connection.
	 */
	public async connect(): Promise<void> {
		this._users++;
		try {
			this._connecting ??= this._open();
			await this._connecting;
		} catch (error) {
			this._users--;
			this._connecting = null;
			throw error;
		}
	}

	/**
	 * Releases one use, closing the connections this transport created after the last.
	 */
	public async close(): Promise<void> {
		if (!this._users) return;
		this._users--;
		if (this._users) return;
		this._connecting = null;
		this._subscriber.disconnect();
		if (this._ownsCommand) await this._command.quit().catch(() => this._command.disconnect());
	}

	/**
	 * Publishes a message.
	 */
	public publish(channel: string, message: string): Promise<number> {
		return this._command.publish(channel, message);
	}

	/**
	 * Subscribes to channels.
	 */
	public async subscribe(channels: string[]): Promise<void> {
		if (channels.length) await this._subscriber.subscribe(...channels);
	}

	/**
	 * Unsubscribes from channels. An empty list unsubscribes from nothing.
	 */
	public async unsubscribe(channels: string[]): Promise<void> {
		if (channels.length && this._subscriber.status === "ready")
			await this._subscriber.unsubscribe(...channels);
	}

	/**
	 * Listens for messages.
	 */
	public onMessage(listener: (channel: string, message: string) => void): () => void {
		this._messageListeners.add(listener);
		return () => this._messageListeners.delete(listener);
	}

	/**
	 * Listens for subscriber reconnects and ends.
	 */
	public onDisconnect(listener: () => void): () => void {
		this._disconnectListeners.add(listener);
		return () => this._disconnectListeners.delete(listener);
	}

	/**
	 * Claims a key with `SET NX PX`.
	 */
	public async claim(key: string, ttlMs: number): Promise<boolean> {
		return (await this._command.set(key, "1", "PX", ttlMs, "NX")) === "OK";
	}

	/**
	 * Writes an instance's entry and keeps the hash alive while heartbeats continue.
	 */
	public async register(registry: string, record: InstanceRecord): Promise<void> {
		await this._command
			.multi()
			.hset(registry, record.id, JSON.stringify(record))
			.pexpire(registry, REGISTRY_IDLE_MS)
			.exec();
	}

	/**
	 * Removes an instance's entry.
	 */
	public async deregister(registry: string, instanceId: string): Promise<void> {
		await this._command.hdel(registry, instanceId);
	}

	/**
	 * Lists live instances and removes stale or malformed entries.
	 */
	public async instances(registry: string): Promise<InstanceRecord[]> {
		const entries = await this._command.hgetall(registry);
		const now = Date.now();
		const live: InstanceRecord[] = [];
		const stale: string[] = [];
		for (const [id, raw] of Object.entries(entries)) {
			const record = parseInstance(raw);
			if (record && record.id === id && record.expiresAt > now) live.push(record);
			else stale.push(id);
		}
		if (stale.length) await this._command.hdel(registry, ...stale);
		return live;
	}

	/**
	 * Connects the command connection, unless it's someone else's and already open, and the
	 * subscriber.
	 */
	private async _open(): Promise<void> {
		if (this._command.status === "wait" || this._command.status === "end")
			await this._command.connect();
		if (this._subscriber.status === "wait" || this._subscriber.status === "end")
			await this._subscriber.connect();
	}
}
