/**
 * One live service instance, as advertised in its service's registry.
 */
export interface InstanceRecord {
	/**
	 * A random ID naming the instance's own channel.
	 */
	id: string;

	/**
	 * How many partitions the service is split into, or 0 when the instance isn't partitioned.
	 */
	partitionCount: number;

	/**
	 * The partitions this instance answers.
	 */
	owned: number[];

	/**
	 * Unix milliseconds after which the record is stale unless renewed.
	 */
	expiresAt: number;
}

/**
 * The broker operations the client and service need. A transport may be shared by a client and a
 * service in one process.
 */
export interface Transport {
	/**
	 * Opens the connections. Calls are counted, so a client and a service can share a transport.
	 */
	connect(): Promise<void>;

	/**
	 * Releases one connect() call, closing the connections this transport created after the last.
	 */
	close(): Promise<void>;

	/**
	 * Publishes a message.
	 *
	 * @returns How many subscribers received it.
	 */
	publish(channel: string, message: string): Promise<number>;

	/**
	 * Subscribes to channels, keeping the subscriptions across reconnects.
	 */
	subscribe(channels: string[]): Promise<void>;

	/**
	 * Unsubscribes from channels.
	 */
	unsubscribe(channels: string[]): Promise<void>;

	/**
	 * Listens for messages on any subscribed channel.
	 *
	 * @returns Removes the listener.
	 */
	onMessage(listener: (channel: string, message: string) => void): () => void;

	/**
	 * Listens for lost subscriber connections, after which messages may have been missed.
	 *
	 * @returns Removes the listener.
	 */
	onDisconnect(listener: () => void): () => void;

	/**
	 * Claims a key if no one holds it.
	 *
	 * @param key The key to claim.
	 * @param ttlMs How long the claim lasts.
	 * @returns Whether this caller got the claim.
	 */
	claim(key: string, ttlMs: number): Promise<boolean>;

	/**
	 * Adds or renews an instance in a registry.
	 */
	register(registry: string, record: InstanceRecord): Promise<void>;

	/**
	 * Removes an instance from a registry.
	 */
	deregister(registry: string, instanceId: string): Promise<void>;

	/**
	 * Lists a registry's live instances, removing stale ones.
	 */
	instances(registry: string): Promise<InstanceRecord[]>;
}
