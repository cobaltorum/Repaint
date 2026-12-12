/**
 * Where the bot lists the servers that read custom statuses, each scored by when it last said so.
 * The gateway relay reads the same keys.
 *
 * @param namespace The gateway's namespace.
 * @returns The key.
 */
export function statusServersKey(namespace: string): string {
	return `${namespace}:statuses:guilds`;
}

/**
 * Where the relay says it reads statuses.
 *
 * @param namespace The gateway's namespace.
 * @returns The key.
 */
export function statusRelayKey(namespace: string): string {
	return `${namespace}:statuses:relay`;
}

/**
 * Where statuses left unread are counted, by server, for a UTC day.
 *
 * @param namespace The gateway's namespace.
 * @param day The day, such as "2026-12-04".
 * @returns The key.
 */
export function droppedStatusesKey(namespace: string, day: string): string {
	return `${namespace}:statuses:dropped:${day}`;
}

/**
 * How often the bot says which servers read statuses, in milliseconds.
 */
export const STATUS_REFRESH_MS = 30_000;

/**
 * How long a server stays listed after it was last said, in milliseconds.
 */
export const STATUS_FRESH_MS = 90_000;

/**
 * How long counts of unread statuses are kept, in seconds.
 */
export const DROPPED_KEPT_SECONDS = 15 * 86_400;

/**
 * How many days of unread statuses the dashboard counts.
 */
export const DROPPED_DAYS = 14;

/**
 * The activity ID the relay gives a status that changed from another.
 */
export const STATUS_CHANGED = "changed";

/**
 * How long a status must hold before it's read, in milliseconds.
 */
export const STATUS_HOLD_MS = 60_000;

/**
 * The most statuses held at once.
 */
export const MAX_PENDING_STATUSES = 10_000;

/**
 * A member's status waiting out its minute.
 */
export interface PendingStatus {
	/** The server. */
	readonly guildId: string;

	/** The member. */
	readonly memberId: string;

	/** The status's value. */
	readonly value: string;

	/** Whether it replaced another. */
	readonly isChange: boolean;
}

/**
 * Holds members' statuses until they've held a minute, so one cycled quickly never spends a scan.
 * A status changed while it waits starts its minute again.
 */
export class HeldStatuses {
	/**
	 * Each member's status and when it's due, the soonest first.
	 */
	private readonly _held = new Map<string, { status: PendingStatus; due: number }>();

	/**
	 * How long a status must hold, in milliseconds.
	 */
	private readonly _holdMs: number;

	/**
	 * The most held at once.
	 */
	private readonly _most: number;

	/**
	 * @param holdMs How long a status must hold, in milliseconds.
	 * @param most The most held at once.
	 */
	public constructor(holdMs = STATUS_HOLD_MS, most = MAX_PENDING_STATUSES) {
		this._holdMs = holdMs;
		this._most = most;
	}

	/**
	 * How many statuses are held.
	 */
	public get size(): number {
		return this._held.size;
	}

	/**
	 * Holds a member's status.
	 *
	 * @param status The status.
	 * @param now The time, in milliseconds.
	 * @returns Whether there was room.
	 */
	public add(status: PendingStatus, now: number): boolean {
		const key = keyOf(status.guildId, status.memberId);
		const waiting = this._held.get(key);

		if (!waiting && this._held.size >= this._most) return false;

		const joined = {
			...status,
			isChange: status.isChange || waiting?.status.isChange === true
		};

		if (waiting?.status.value === status.value) waiting.status = joined;
		else {
			this._held.delete(key);
			this._held.set(key, { status: joined, due: now + this._holdMs });
		}

		return true;
	}

	/**
	 * Forgets a member's status, as when it's taken away or they leave.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 */
	public remove(guildId: string, memberId: string): void {
		this._held.delete(keyOf(guildId, memberId));
	}

	/**
	 * Takes the statuses that held their minute.
	 *
	 * @param now The time, in milliseconds.
	 * @param most The most taken.
	 * @returns The statuses.
	 */
	public due(now: number, most: number): PendingStatus[] {
		const due: PendingStatus[] = [];

		for (const [key, { status, due: at }] of this._held) {
			if (due.length >= most || at > now) break;

			this._held.delete(key);
			due.push(status);
		}

		return due;
	}

	/**
	 * Takes every status held, as when stopping.
	 *
	 * @returns The statuses.
	 */
	public drain(): PendingStatus[] {
		const waiting = [...this._held.values()].map(entry => entry.status);

		this._held.clear();

		return waiting;
	}
}

/**
 * Keys a member.
 *
 * @param guildId The server.
 * @param memberId The member.
 * @returns The key.
 */
function keyOf(guildId: string, memberId: string): string {
	return `${guildId}:${memberId}`;
}
