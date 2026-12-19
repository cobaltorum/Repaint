import type { Transport } from "../Transport.js";

/**
 * How often an instance renews its registry entry.
 */
const HEARTBEAT_MS = 5_000;

/**
 * How long a registry entry lives without renewal.
 */
const ENTRY_TTL_MS = 15_000;

/**
 * What an instance advertises in the registry.
 */
export interface HeartbeatOptions {
	/**
	 * Writes and removes the entry.
	 */
	transport: Transport;

	/**
	 * The registry hash's key.
	 */
	registry: string;

	/**
	 * The instance's ID.
	 */
	instanceId: string;

	/**
	 * How many partitions the service is split into, or 0 when it isn't.
	 */
	partitionCount: number;

	/**
	 * The partitions this instance owns.
	 */
	owned: readonly number[];

	/**
	 * Receives failed renewals.
	 */
	report(error: unknown): void;
}

/**
 * Keeps an instance's registry entry alive. Clients read the registry to learn the partition
 * count and which instances are alive; an entry that stops being renewed expires in 15 seconds.
 */
export class Heartbeat {
	/**
	 * The renewal timer, while beating.
	 */
	private _timer: ReturnType<typeof setInterval> | null = null;

	/**
	 * @param _options The registry, the instance and what it owns.
	 */
	public constructor(private readonly _options: HeartbeatOptions) {}

	/**
	 * Writes the entry, then renews it every 5 seconds.
	 */
	public async start(): Promise<void> {
		await this._write();
		this._timer = setInterval(() => void this._write().catch(this._options.report), HEARTBEAT_MS);
		this._timer.unref();
	}

	/**
	 * Stops renewing the entry. It stays until `remove` or until it expires.
	 */
	public stop(): void {
		if (this._timer) clearInterval(this._timer);
		this._timer = null;
	}

	/**
	 * Removes the entry, so clients stop counting this instance at once.
	 */
	public async remove(): Promise<void> {
		await this._options.transport.deregister(this._options.registry, this._options.instanceId);
	}

	/**
	 * Writes the entry with a fresh expiry.
	 */
	private _write(): Promise<void> {
		const { transport, registry, instanceId, partitionCount, owned } = this._options;
		return transport.register(registry, {
			id: instanceId,
			partitionCount,
			owned: [...owned],
			expiresAt: Date.now() + ENTRY_TTL_MS
		});
	}
}
