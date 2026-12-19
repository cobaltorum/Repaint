import { parseInstance } from "../Protocol.js";
import type { InstanceRecord, Transport } from "../Transport.js";

/**
 * The shared state that in-process transports talk through, standing in for a Redis server.
 */
export class MemoryBroker {
	/**
	 * The transports subscribed to each channel.
	 */
	public readonly channels = new Map<string, Set<MemoryTransport>>();

	/**
	 * Claimed keys and the Unix milliseconds they expire at.
	 */
	public readonly claims = new Map<string, number>();

	/**
	 * Registry hashes: registry key, then instance ID, then the stored record.
	 */
	public readonly registries = new Map<string, Map<string, string>>();
}

/**
 * The broker used when none is passed.
 */
const DEFAULT_BROKER = new MemoryBroker();

/**
 * An in-process transport for tests and single-process setups. Messages are delivered
 * asynchronously, like they are over Redis.
 */
export class MemoryTransport implements Transport {
	/**
	 * The broker this transport talks through.
	 */
	public readonly broker: MemoryBroker;

	/**
	 * The channels this transport is subscribed to.
	 */
	private readonly _channels = new Set<string>();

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
	 * @param broker The broker to talk through. Transports only reach each other on one broker.
	 */
	public constructor(broker: MemoryBroker = DEFAULT_BROKER) {
		this.broker = broker;
	}

	/**
	 * Counts a new user; the broker is always reachable.
	 */
	public connect(): Promise<void> {
		this._users++;
		return Promise.resolve();
	}

	/**
	 * Releases one user, dropping every subscription once none are left.
	 */
	public async close(): Promise<void> {
		this._users = Math.max(0, this._users - 1);
		if (!this._users) await this.unsubscribe([...this._channels]);
	}

	/**
	 * Delivers a message to each subscribed transport on a later tick.
	 *
	 * @returns How many transports are subscribed to the channel.
	 */
	public async publish(channel: string, message: string): Promise<number> {
		const subscribers = [...(this.broker.channels.get(channel) ?? [])];
		setImmediate(() => {
			for (const subscriber of subscribers) subscriber._deliver(channel, message);
		});
		return subscribers.length;
	}

	/**
	 * Subscribes to channels.
	 */
	public async subscribe(channels: string[]): Promise<void> {
		for (const channel of channels) {
			this._channels.add(channel);
			let subscribers = this.broker.channels.get(channel);
			if (!subscribers) this.broker.channels.set(channel, (subscribers = new Set()));
			subscribers.add(this);
		}
	}

	/**
	 * Unsubscribes from channels.
	 */
	public async unsubscribe(channels: string[]): Promise<void> {
		for (const channel of channels) {
			this._channels.delete(channel);
			const subscribers = this.broker.channels.get(channel);
			subscribers?.delete(this);
			if (subscribers?.size === 0) this.broker.channels.delete(channel);
		}
	}

	/**
	 * Listens for messages.
	 */
	public onMessage(listener: (channel: string, message: string) => void): () => void {
		this._messageListeners.add(listener);
		return () => this._messageListeners.delete(listener);
	}

	/**
	 * Listens for simulated disconnects.
	 */
	public onDisconnect(listener: () => void): () => void {
		this._disconnectListeners.add(listener);
		return () => this._disconnectListeners.delete(listener);
	}

	/**
	 * Claims a key if it's free or expired.
	 */
	public async claim(key: string, ttlMs: number): Promise<boolean> {
		const now = Date.now();
		if ((this.broker.claims.get(key) ?? 0) > now) return false;
		this.broker.claims.set(key, now + ttlMs);
		return true;
	}

	/**
	 * Adds or renews an instance.
	 */
	public async register(registry: string, record: InstanceRecord): Promise<void> {
		let entries = this.broker.registries.get(registry);
		if (!entries) this.broker.registries.set(registry, (entries = new Map()));
		entries.set(record.id, JSON.stringify(record));
	}

	/**
	 * Removes an instance.
	 */
	public async deregister(registry: string, instanceId: string): Promise<void> {
		this.broker.registries.get(registry)?.delete(instanceId);
	}

	/**
	 * Lists live instances, removing stale ones.
	 */
	public async instances(registry: string): Promise<InstanceRecord[]> {
		const entries = this.broker.registries.get(registry);
		if (!entries) return [];
		const now = Date.now();
		const live: InstanceRecord[] = [];
		for (const [id, raw] of entries) {
			const record = parseInstance(raw);
			if (record && record.expiresAt > now) live.push(record);
			else entries.delete(id);
		}
		return live;
	}

	/**
	 * Tells listeners the connection dropped, as a Redis reconnect would. Subscriptions are kept,
	 * as RedisTransport restores them.
	 */
	public simulateDisconnect(): void {
		for (const listener of this._disconnectListeners) listener();
	}

	/**
	 * Hands a published message to this transport's listeners.
	 *
	 * @param channel The channel it was published on.
	 * @param message The message.
	 */
	private _deliver(channel: string, message: string): void {
		if (!this._channels.has(channel)) return;
		for (const listener of this._messageListeners) listener(channel, message);
	}
}
