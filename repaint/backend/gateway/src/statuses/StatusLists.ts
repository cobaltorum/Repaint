import type { Redis } from "ioredis";

import {
	DROPPED_KEPT_SECONDS,
	STATUS_FRESH_MS,
	STATUS_REFRESH_MS,
	droppedStatusesKey,
	statusRelayKey,
	statusServersKey
} from "./Contract.js";

/**
 * How long a list read last is trusted, in milliseconds. Past it no server is taken as listed.
 */
export const STALE_LIST_MS = 5 * 60_000;

/**
 * What the lists work with.
 */
export interface StatusListsDependencies {
	/** The relay's own Redis connection. */
	readonly redis: Redis;

	/** The gateway's namespace. */
	readonly namespace: string;

	/**
	 * Takes the counts of left-out statuses, by server.
	 *
	 * @returns The counts.
	 */
	takeDropped(): Map<string, number>;

	/**
	 * Gives back counts that couldn't be written.
	 *
	 * @param counts The counts.
	 */
	countDropped(counts: Map<string, number>): void;

	/**
	 * Reads the clock.
	 *
	 * @returns The time, in milliseconds.
	 */
	now(): number;

	/**
	 * Hears of a failure.
	 *
	 * @param error What went wrong.
	 */
	onError(error: unknown): void;
}

/**
 * Keeps the list of servers that read custom statuses, read from Redis every 30 seconds, and
 * writes the counts of statuses left out.
 */
export default class StatusLists {
	/**
	 * What the lists work with.
	 */
	private readonly _dependencies: StatusListsDependencies;

	/**
	 * The servers listed when last read.
	 */
	private _servers: ReadonlySet<string> = new Set();

	/**
	 * When the list was last read.
	 */
	private _readAt = Number.NEGATIVE_INFINITY;

	/**
	 * The timer that reads it again.
	 */
	private _timer: ReturnType<typeof setInterval> | null = null;

	/**
	 * Whether a read is running.
	 */
	private _isRefreshing = false;

	/**
	 * @param dependencies What the lists work with.
	 */
	public constructor(dependencies: StatusListsDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Checks whether a server reads statuses, as last read, while the list is fresh.
	 *
	 * @param guildId The server.
	 * @returns Whether it does.
	 */
	public readonly isListed = (guildId: string): boolean =>
		this._dependencies.now() - this._readAt < STALE_LIST_MS && this._servers.has(guildId);

	/**
	 * Reads the list, and goes on reading it.
	 *
	 * @returns A promise that resolves once it's first read.
	 */
	public async start(): Promise<void> {
		await this.refresh();
		this._timer = setInterval(() => void this.refresh(), STATUS_REFRESH_MS);
		this._timer.unref();
	}

	/**
	 * Reads the list again and writes what was left out.
	 *
	 * @returns A promise that resolves once it's done.
	 */
	public async refresh(): Promise<void> {
		if (this._isRefreshing) return;

		this._isRefreshing = true;

		try {
			await this._read();
			await this._write();
		} catch (error) {
			this._dependencies.onError(error);
		} finally {
			this._isRefreshing = false;
		}
	}

	/**
	 * Stops reading, writes what was left out, and says statuses are no longer read.
	 *
	 * @returns A promise that resolves once it's stopped.
	 */
	public async stop(): Promise<void> {
		if (this._timer) clearInterval(this._timer);

		this._timer = null;

		try {
			await this._write();
			await this._dependencies.redis.del(statusRelayKey(this._dependencies.namespace));
		} catch (error) {
			this._dependencies.onError(error);
		}
	}

	/**
	 * Reads the servers listed lately, and says statuses are read.
	 *
	 * @returns A promise that resolves once it's read.
	 */
	private async _read(): Promise<void> {
		const { redis, namespace, now } = this._dependencies;
		const at = now();
		const servers = await redis.zrangebyscore(
			statusServersKey(namespace),
			at - STATUS_FRESH_MS,
			"+inf"
		);

		this._servers = new Set(servers);
		this._readAt = at;
		await redis.set(statusRelayKey(namespace), "1", "PX", STATUS_FRESH_MS);
	}

	/**
	 * Adds the counts of left-out statuses to the day's, giving them back where that fails.
	 *
	 * @returns A promise that resolves once they're written.
	 */
	private async _write(): Promise<void> {
		const { redis, namespace, now } = this._dependencies;
		const counts = this._dependencies.takeDropped();

		if (!counts.size) return;

		const key = droppedStatusesKey(namespace, new Date(now()).toISOString().slice(0, 10));

		try {
			const pipeline = redis.pipeline();

			for (const [guildId, count] of counts) pipeline.hincrby(key, guildId, count);

			pipeline.expire(key, DROPPED_KEPT_SECONDS);

			const replies = await pipeline.exec();

			if (!replies || replies.some(([error]) => error))
				throw new Error("Counts of unread statuses couldn't be written.");
		} catch (error) {
			this._dependencies.countDropped(counts);
			throw error;
		}
	}
}
